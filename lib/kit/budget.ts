import { getRedis } from "./redis";

function todayKey(name: string): string {
  return `budget:${name}:${new Date().toISOString().slice(0, 10)}`; // resets at midnight UTC
}

/** True while today's spend (in whatever unit you count: tokens, seconds, images) is under the limit. */
export async function withinBudget(name: string, dailyLimit: number): Promise<boolean> {
  const redis = getRedis();
  if (!redis) return true;
  const spent = (await redis.get<number>(todayKey(name))) ?? 0;
  return spent < dailyLimit;
}

export async function spendBudget(name: string, amount: number): Promise<void> {
  const redis = getRedis();
  if (!redis || amount <= 0) return;
  const key = todayKey(name);
  await redis.incrby(key, Math.ceil(amount));
  await redis.expire(key, 60 * 60 * 48);
}
