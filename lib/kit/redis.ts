import { Redis } from "@upstash/redis";

let client: Redis | null | undefined;

/** Shared Upstash client. Returns null when not configured, so local dev works without it. */
export function getRedis(): Redis | null {
  if (client !== undefined) return client;
  const url = process.env.UPSTASH_REDIS_REST_URL ?? process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN ?? process.env.KV_REST_API_TOKEN;
  client = url && token ? new Redis({ url, token }) : null;
  if (!client) {
    console.warn("[kit] Upstash not configured: rate limits, cache and budget are off (fine for local dev).");
  }
  return client;
}
