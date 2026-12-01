import { createHash } from "node:crypto";
import { getRedis } from "./redis";

export function hashKey(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 32);
}

export async function getCached<T>(key: string): Promise<T | null> {
  const redis = getRedis();
  if (!redis) return null;
  try {
    return await redis.get<T>(key);
  } catch (e) {
    console.error("[kit] cache read failed", e);
    return null;
  }
}

export async function setCached<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
  const redis = getRedis();
  if (!redis) return;
  try {
    await redis.set(key, value, { ex: ttlSeconds });
  } catch (e) {
    console.error("[kit] cache write failed", e);
  }
}
