import type { NextRequest } from "next/server";
import { getCached, hashKey, setCached } from "../../../lib/kit/cache";
import { spendBudget, withinBudget } from "../../../lib/kit/budget";
import { checkRateLimit } from "../../../lib/kit/ratelimit";
import { clientIp } from "../../../lib/kit/client-ip";
import { SafeFetchError } from "../../../lib/kit/safe-fetch";
import { cerebrasConfig, RateLimitError } from "../../../lib/llm";
import { runPool } from "../../../lib/pool";
import { chunk, judgeTabs, prepareTab, PROMPT_VERSION, type PreparedTab, type TabResult } from "../../../lib/triage";
import { extractUrls } from "../../../lib/urls";

export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_TABS = Number(process.env.MAX_TABS ?? 20);
const TABS_PER_REQUEST = Number(process.env.TABS_PER_REQUEST ?? 10);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 2); // model requests in flight per run
// Shared by every visitor: keep the whole demo under the provider's per-minute request limit.
const PROVIDER_REQUESTS_PER_MINUTE = Number(process.env.CEREBRAS_REQUESTS_PER_MINUTE ?? 5);
const RUNS_PER_HOUR = Number(process.env.RUNS_PER_HOUR ?? 5);
const DAILY_TOKEN_BUDGET = Number(process.env.DAILY_TOKEN_BUDGET ?? 900_000);
const CACHE_TTL_SECONDS = 60 * 60 * 24;

type StreamEvent =
  | { type: "start"; urls: string[]; found: number; duplicates: number; capped: boolean }
  | { type: "tab"; index: number; result: TabResult; cached: boolean }
  | { type: "tab-error"; index: number; url: string; message: string; retryable: boolean }
  | { type: "done"; totalMs: number }
  | { type: "error"; message: string };

function jsonError(message: string, status: number): Response {
  return Response.json({ error: message }, { status });
}

export async function POST(req: NextRequest): Promise<Response> {
  let body: { text?: unknown; focus?: unknown };
  try {
    body = await req.json();
  } catch {
    return jsonError("Send a JSON body with a text field.", 400);
  }

  const text = typeof body.text === "string" ? body.text : "";
  const focus = typeof body.focus === "string" ? body.focus.trim().slice(0, 200) : "";
  if (text.length > 50_000) return jsonError("That's a lot of text. Paste just the links, up to 50,000 characters.", 400);

  const { urls, duplicates } = extractUrls(text);
  if (urls.length === 0) {
    return jsonError("No links found. Paste text that includes links starting with http:// or https://.", 400);
  }

  const limit = await checkRateLimit("triage", clientIp(req.headers), RUNS_PER_HOUR, "1 h");
  if (!limit.ok) {
    const minutes = Math.max(1, Math.ceil((limit.resetAt - Date.now()) / 60_000));
    return jsonError(`You've used all ${RUNS_PER_HOUR} sorts for this hour. More open up in about ${minutes} min.`, 429);
  }
  if (!(await withinBudget("triage", DAILY_TOKEN_BUDGET))) {
    return jsonError(
      "Tab Bankruptcy has used today's budget and resets at midnight UTC. The demo video on GitHub shows it in action.",
      503,
    );
  }

  const batch = urls.slice(0, MAX_TABS);
  const cfg = cerebrasConfig();
  const encoder = new TextEncoder();
  const started = performance.now();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let open = true;
      const send = (event: StreamEvent) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
        } catch {
          open = false; // the visitor closed the page
        }
      };
      const cacheKey = (url: string) => `triage:${PROMPT_VERSION}:${hashKey(`${url}|${focus.toLowerCase()}`)}`;

      let tokensSpent = 0;
      try {
        send({ type: "start", urls: batch, found: urls.length, duplicates, capped: urls.length > MAX_TABS });

        // 1. Serve cached tabs instantly, fetch the rest in parallel.
        const toJudge: { index: number; tab: PreparedTab }[] = [];
        await runPool(
          batch.map((url, index) => ({ url, index })),
          6,
          async ({ url, index }) => {
            const cached = await getCached<TabResult>(cacheKey(url));
            if (cached) {
              send({ type: "tab", index, result: cached, cached: true });
              return;
            }
            try {
              toJudge.push({ index, tab: await prepareTab(url) });
            } catch (e) {
              console.warn(`[triage] ${url} failed: ${e instanceof Error ? e.message : e}`);
              send({
                type: "tab-error",
                index,
                url,
                retryable: false,
                message: e instanceof SafeFetchError ? e.message : "Couldn't read this one. Check it yourself.",
              });
            }
          },
        );

        // 2. Judge the fetched tabs several per request, staying under the shared per-minute limit.
        toJudge.sort((a, b) => a.index - b.index);
        await runPool(chunk(toJudge, TABS_PER_REQUEST), CONCURRENCY, async (group) => {
          const slot = await checkRateLimit("provider", "all-visitors", PROVIDER_REQUESTS_PER_MINUTE, "1 m");
          if (!slot.ok) {
            const seconds = Math.max(5, Math.ceil((slot.resetAt - Date.now()) / 1000));
            for (const { index, tab } of group) {
              send({
                type: "tab-error",
                index,
                url: tab.url,
                retryable: true,
                message: `Lots of people are sorting right now. Try again in about ${seconds} seconds.`,
              });
            }
            return;
          }

          try {
            const outcome = await judgeTabs(
              group.map((g) => g.tab),
              focus,
              cfg,
              req.signal,
            );
            tokensSpent += outcome.tokens;
            console.log(
              `[triage] ${group.length} tabs in one request: model ${Math.round(outcome.ms)} ms, ${outcome.tokens} tokens` +
                (outcome.attempts > 1 ? `, ${outcome.attempts} attempts` : ""),
            );
            await Promise.all(
              group.map(async ({ index, tab }, i) => {
                const result = outcome.results[i];
                if (result) {
                  send({ type: "tab", index, result, cached: false });
                  await setCached(cacheKey(tab.url), result, CACHE_TTL_SECONDS);
                } else {
                  send({ type: "tab-error", index, url: tab.url, retryable: true, message: "The model skipped this one. Try again." });
                }
              }),
            );
          } catch (e) {
            const retryable = e instanceof RateLimitError;
            console.warn(`[triage] request for ${group.length} tabs failed: ${e instanceof Error ? e.message : e}`);
            for (const { index, tab } of group) {
              send({
                type: "tab-error",
                index,
                url: tab.url,
                retryable,
                message: retryable
                  ? "Cerebras is at its per-minute limit. Try again in about a minute."
                  : "Couldn't sort this one. Check it yourself.",
              });
            }
          }
        });

        const totalMs = performance.now() - started;
        console.log(`[triage] ${batch.length} tabs done in ${(totalMs / 1000).toFixed(1)} s`);
        send({ type: "done", totalMs });
      } catch (e) {
        console.error("[triage] run failed", e);
        send({ type: "error", message: "Sorting stopped partway. Try again in a moment." });
      } finally {
        await spendBudget("triage", tokensSpent).catch(() => {});
        if (open) controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" },
  });
}
