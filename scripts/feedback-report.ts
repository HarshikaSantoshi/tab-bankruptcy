/**
 * Pull opted-in feedback from Upstash and turn it into an eval.
 *
 *   npm run feedback            # last 30 days
 *   npm run feedback -- 90      # last 90 days
 *
 * Writes two files:
 *   feedback-events.jsonl     every raw event, for your own digging
 *   feedback-dataset.jsonl    one labeled row per tab: what the model said vs. what the person did,
 *                             shaped for upload to LangSmith (inputs / outputs / metadata)
 *
 * How each tab gets its label is documented in lib/feedback/labels.ts.
 */
import { writeFileSync } from "node:fs";
import { getRedis } from "../lib/kit/redis";
import type { StoredEvent } from "../lib/feedback/schema";
import { buildRows, type Verdict } from "../lib/feedback/labels";

const days = Number(process.argv[2] ?? 30);

function dateKeys(n: number): string[] {
  const keys: string[] = [];
  for (let i = 0; i < n; i++) {
    const d = new Date(Date.now() - i * 86_400_000);
    keys.push(`feedback:${d.toISOString().slice(0, 10)}`);
  }
  return keys;
}

async function main() {
  const redis = getRedis();
  if (!redis) throw new Error("Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN in .env.local");

  const events: StoredEvent[] = [];
  for (const key of dateKeys(days)) {
    const items = await redis.lrange<unknown>(key, 0, -1);
    for (const item of items) {
      // Upstash may hand back parsed objects or raw JSON strings.
      events.push((typeof item === "string" ? JSON.parse(item) : item) as StoredEvent);
    }
  }
  events.sort((a, b) => a.at.localeCompare(b.at));
  writeFileSync("feedback-events.jsonl", events.map((e) => JSON.stringify(e)).join("\n"));

  const rows = buildRows(events);

  const labeled = rows.filter((r) => r.sorted && r.label);
  const dataset = labeled.map((r) => ({
    inputs: { url: r.url, title: r.sorted!.title, focus: r.sorted!.focus },
    outputs: { verdict: r.label },
    metadata: {
      modelVerdict: r.sorted!.verdict,
      model: r.sorted!.model,
      promptVersion: r.sorted!.promptVersion,
      labelSource: r.labelSource,
      installId: r.installId,
      gist: r.sorted!.gist,
    },
  }));
  writeFileSync("feedback-dataset.jsonl", dataset.map((d) => JSON.stringify(d)).join("\n"));

  // ---- summary ----
  const installs = new Set(events.map((e) => e.installId));
  const sortedCount = rows.filter((r) => r.sorted).length;
  const agree = labeled.filter((r) => r.label === r.sorted!.verdict).length;
  const moved = labeled.filter((r) => r.labelSource === "moved").length;

  console.log(`Last ${days} days: ${events.length} events from ${installs.size} install(s).`);
  console.log(`${sortedCount} tabs sorted, ${labeled.length} with a decision (${moved} moved, ${labeled.length - moved} accepted as a group).`);
  if (!labeled.length) return;
  console.log(`\nThe model agreed with people on ${agree} of ${labeled.length} tabs (${Math.round((agree / labeled.length) * 100)}%).\n`);

  const verdicts: Verdict[] = ["read", "save", "close"];
  console.log("Rows: what the model said. Columns: what people chose.\n");
  console.log(`| model \\ person | ${verdicts.join(" | ")} |`);
  console.log(`|---|${verdicts.map(() => "---").join("|")}|`);
  for (const said of verdicts) {
    const counts = verdicts.map((chose) => labeled.filter((r) => r.sorted!.verdict === said && r.label === chose).length);
    console.log(`| ${said} | ${counts.join(" | ")} |`);
  }

  const byVersion = new Map<string, { agree: number; total: number }>();
  for (const r of labeled) {
    const v = `${r.sorted!.model} / prompt ${r.sorted!.promptVersion}`;
    const entry = byVersion.get(v) ?? { agree: 0, total: 0 };
    entry.total++;
    if (r.label === r.sorted!.verdict) entry.agree++;
    byVersion.set(v, entry);
  }
  if (byVersion.size > 1) {
    console.log("\nBy model and prompt version:");
    for (const [v, { agree: a, total }] of byVersion) console.log(`- ${v}: ${a}/${total} (${Math.round((a / total) * 100)}%)`);
  }

  console.log("\nWrote feedback-events.jsonl and feedback-dataset.jsonl");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
