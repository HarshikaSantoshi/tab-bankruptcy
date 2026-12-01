/**
 * Minimal client for any OpenAI-compatible chat API (Cerebras, and whatever
 * provider you benchmark against).
 */

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export type ProviderConfig = {
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  extraBody?: Record<string, unknown>;
};

export type CallStats = {
  ms: number;
  promptTokens: number;
  completionTokens: number;
  attempts: number;
  waitedMs: number; // time spent waiting out rate limits
};

/** The provider said "too many requests" and asked us to wait longer than we're willing to. */
export class RateLimitError extends Error {}

const ATTEMPT_TIMEOUT_MS = 20_000; // one stuck request shouldn't hold up the whole pile
const MAX_RETRY_WAIT_MS = 3_000; // if asked to wait longer than this, give up on the tab instead

function rateLimitHeaders(headers: Headers): string {
  const parts: string[] = [];
  headers.forEach((value, key) => {
    if (key.startsWith("x-ratelimit") || key === "retry-after") parts.push(`${key}=${value}`);
  });
  return parts.join(" ") || "no rate-limit headers";
}

type ChatResponse = {
  choices?: { message?: { content?: string | null } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
};

export function cerebrasConfig(): ProviderConfig {
  const apiKey = process.env.CEREBRAS_API_KEY;
  if (!apiKey) throw new Error("CEREBRAS_API_KEY is not set");
  const effort = process.env.CEREBRAS_REASONING_EFFORT ?? "low";
  return {
    name: "Cerebras",
    baseUrl: "https://api.cerebras.ai/v1",
    apiKey,
    model: process.env.CEREBRAS_MODEL || "gpt-oss-120b",
    extraBody: effort ? { reasoning_effort: effort } : undefined,
  };
}

/** One non-streaming completion, retrying briefly if the provider rate-limits us. */
export async function chatOnce(
  cfg: ProviderConfig,
  messages: ChatMessage[],
  { maxTokens = 700, signal, retries = 2 }: { maxTokens?: number; signal?: AbortSignal; retries?: number } = {},
): Promise<{ text: string; stats: CallStats }> {
  const start = performance.now();
  let waitedMs = 0;

  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(ATTEMPT_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

    let res: Response;
    try {
      res = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({ model: cfg.model, messages, max_completion_tokens: maxTokens, ...cfg.extraBody }),
        signal: combined,
      });
    } catch (e) {
      if (timeout.aborted) throw new Error(`${cfg.name} didn't answer within ${ATTEMPT_TIMEOUT_MS / 1000}s`);
      throw e;
    }

    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("retry-after"));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 800 * (attempt + 1);
      console.warn(`[llm] ${cfg.name} rate-limited us (attempt ${attempt + 1}): ${rateLimitHeaders(res.headers)}`);
      if (attempt < retries && waitMs <= MAX_RETRY_WAIT_MS) {
        waitedMs += waitMs;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }
      throw new RateLimitError(`${cfg.name} is busy (asked us to wait ${Math.round(waitMs / 1000)}s)`);
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`${cfg.name} request failed (${res.status}): ${detail.slice(0, 300)}`);
    }

    const data = (await res.json()) as ChatResponse;
    return {
      text: data.choices?.[0]?.message?.content ?? "",
      stats: {
        ms: performance.now() - start,
        promptTokens: data.usage?.prompt_tokens ?? 0,
        completionTokens: data.usage?.completion_tokens ?? 0,
        attempts: attempt + 1,
        waitedMs,
      },
    };
  }
}
