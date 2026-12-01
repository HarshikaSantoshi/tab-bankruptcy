/**
 * Produces the "Results" section of the README: how long it takes to sort a
 * pile of tabs on Cerebras vs. any other OpenAI-compatible provider. Pages are
 * fetched once up front so only model time is compared.
 *
 *   npm run bench                       # sample pile
 *   npm run bench -- https://a.com ...  # your own tabs
 *
 * Add COMPARE_NAME / COMPARE_BASE_URL / COMPARE_API_KEY / COMPARE_MODEL to
 * .env.local for the comparison. TABS_PER_REQUEST and CONCURRENCY should match production.
 * Mind the free tier: each run uses ceil(tabs / TABS_PER_REQUEST) of your 5 requests a minute.
 */
import { cerebrasConfig, type ProviderConfig } from "../lib/llm";
import { runPool } from "../lib/pool";
import { chunk, judgeTabs, prepareTab, type PreparedTab, type TabResult } from "../lib/triage";

const SAMPLE = [
  "https://en.wikipedia.org/wiki/Pomodoro_Technique",
  "https://arxiv.org/abs/1706.03762",
  "https://www.paulgraham.com/greatwork.html",
  "https://github.com/trending",
  "https://developer.mozilla.org/en-US/docs/Web/HTTP/Caching",
  "https://news.ycombinator.com/",
  "https://en.wikipedia.org/wiki/Resin_casting",
  "https://simonwillison.net/",
  "https://www.paulgraham.com/hwh.html",
  "https://arxiv.org/abs/2005.14165",
  "https://github.com/vercel/next.js",
];

const CONCURRENCY = Number(process.env.CONCURRENCY ?? 2);
const TABS_PER_REQUEST = Number(process.env.TABS_PER_REQUEST ?? 10);

function providers(): ProviderConfig[] {
  const list = [cerebrasConfig()];
  const { COMPARE_NAME, COMPARE_BASE_URL, COMPARE_API_KEY, COMPARE_MODEL } = process.env;
  if (COMPARE_BASE_URL && COMPARE_API_KEY && COMPARE_MODEL) {
    list.push({
      name: COMPARE_NAME || "Comparison",
      baseUrl: COMPARE_BASE_URL.replace(/\/$/, ""),
      apiKey: COMPARE_API_KEY,
      model: COMPARE_MODEL,
    });
  } else {
    console.log("No COMPARE_* settings found, benchmarking Cerebras only.\n");
  }
  return list;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

async function main() {
  const urls = process.argv.slice(2).length ? process.argv.slice(2) : SAMPLE;

  console.log(`Fetching ${urls.length} pages once...`);
  const prepared: PreparedTab[] = [];
  const fetchStart = performance.now();
  await runPool(urls, 6, async (url) => {
    try {
      const tab = await prepareTab(url);
      prepared.push(tab);
      console.log(`  ${Math.round(tab.fetchMs).toString().padStart(6)} ms  ${url}`);
    } catch (e) {
      console.log(`  skipping ${url}: ${e instanceof Error ? e.message : e}`);
    }
  });
  console.log(`Fetched in ${((performance.now() - fetchStart) / 1000).toFixed(1)} s\n`);

  const rows: string[] = [];
  const verdictsByProvider = new Map<string, TabResult[]>();

  for (const cfg of providers()) {
    const results: TabResult[] = [];
    const requestTimes: number[] = [];
    let failures = 0;
    const start = performance.now();
    await runPool(chunk(prepared, TABS_PER_REQUEST), CONCURRENCY, async (group) => {
      try {
        const outcome = await judgeTabs(group, "", cfg);
        requestTimes.push(outcome.ms);
        for (const r of outcome.results) {
          if (r) results.push(r);
          else failures++;
        }
        console.log(`  ${cfg.name}: ${group.length} tabs in one request, ${Math.round(outcome.ms)} ms, ${outcome.tokens} tokens`);
      } catch (e) {
        failures += group.length;
        console.log(`  ${cfg.name} request for ${group.length} tabs failed: ${e instanceof Error ? e.message : e}`);
      }
    });
    const totalS = (performance.now() - start) / 1000;
    verdictsByProvider.set(cfg.name, results);
    rows.push(
      `| ${cfg.name} (${cfg.model}) | ${results.length} | ${totalS.toFixed(1)} s | ${Math.round(median(requestTimes))} ms | ${failures} |`,
    );
  }

  console.log(`\n${prepared.length} tabs, ${TABS_PER_REQUEST} per request, ${CONCURRENCY} requests at a time.\n`);
  console.log("| Provider | Tabs sorted | Whole pile | Median per request | Failed |");
  console.log("|---|---|---|---|---|");
  rows.forEach((r) => console.log(r));

  // Handy for the post: do the providers agree on what to close?
  const names = [...verdictsByProvider.keys()];
  if (names.length === 2) {
    const [a, b] = names.map((n) => new Map(verdictsByProvider.get(n)!.map((r) => [r.url, r.verdict])));
    const shared = [...a.keys()].filter((u) => b.has(u));
    const agree = shared.filter((u) => a.get(u) === b.get(u)).length;
    console.log(`\nVerdict agreement between ${names[0]} and ${names[1]}: ${agree}/${shared.length} tabs`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
