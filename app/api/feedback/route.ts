import type { NextRequest } from "next/server";
import { getRedis } from "../../../lib/kit/redis";
import { checkRateLimit } from "../../../lib/kit/ratelimit";
import { clientIp } from "../../../lib/kit/client-ip";
import { parseEvent, type StoredEvent } from "../../../lib/feedback/schema";

export const runtime = "nodejs";

const MAX_EVENTS_PER_REQUEST = 100;
const MAX_EVENTS_PER_DAY = 50_000;
const RETENTION_SECONDS = 60 * 60 * 24 * 120;

export async function POST(req: NextRequest): Promise<Response> {
  const redis = getRedis();
  if (!redis) return new Response(null, { status: 204 }); // local dev without Upstash: accept and drop

  const limit = await checkRateLimit("feedback", clientIp(req.headers), 120, "1 h");
  if (!limit.ok) return Response.json({ error: "Too many feedback requests." }, { status: 429 });

  const raw = await req.text();
  if (raw.length > 200_000) return Response.json({ error: "Feedback batch too large." }, { status: 413 });

  let body: { installId?: unknown; events?: unknown };
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json({ error: "Invalid JSON." }, { status: 400 });
  }

  const installId = typeof body.installId === "string" ? body.installId : "";
  if (!/^[a-z0-9-]{8,64}$/i.test(installId)) return Response.json({ error: "Missing install id." }, { status: 400 });
  if (!Array.isArray(body.events)) return Response.json({ error: "Missing events." }, { status: 400 });

  const receivedAt = new Date().toISOString();
  const events: StoredEvent[] = [];
  for (const rawEvent of body.events.slice(0, MAX_EVENTS_PER_REQUEST)) {
    const event = parseEvent(rawEvent);
    if (event) events.push({ ...event, installId, receivedAt });
  }
  if (!events.length) return new Response(null, { status: 204 });

  const key = `feedback:${receivedAt.slice(0, 10)}`;
  await redis.rpush(key, ...events.map((e) => JSON.stringify(e)));
  await redis.ltrim(key, -MAX_EVENTS_PER_DAY, -1);
  await redis.expire(key, RETENTION_SECONDS);

  return new Response(null, { status: 204 });
}
