import { Ratelimit } from "@upstash/ratelimit";
import { getRedis } from "./redis";

type Window = Parameters<typeof Ratelimit.slidingWindow>[1];
const limiters = new Map<string, Ratelimit>();

export type RateLimitResult = { ok: boolean; remaining: number; resetAt: number };

/** Sliding-window limit per visitor, e.g. checkRateLimit("explain", ip, 10, "1 h"). */
export async function checkRateLimit(
  name: string,
  id: string,
  limit: number,
  window: Window,
): Promise<RateLimitResult> {
  const redis = getRedis();
  if (!redis) return { ok: true, remaining: limit, resetAt: Date.now() };

  const key = `${name}:${limit}:${window}`;
  let limiter = limiters.get(key);
  if (!limiter) {
    limiter = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(limit, window),
      prefix: `rl:${name}`,
    });
    limiters.set(key, limiter);
  }
  const res = await limiter.limit(id);
  return { ok: res.success, remaining: res.remaining, resetAt: res.reset };
}
