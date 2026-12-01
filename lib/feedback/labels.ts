import type { StoredEvent } from "./schema";

export type Verdict = "read" | "save" | "close";

export type LabeledRow = {
  installId: string;
  url: string;
  sorted?: Extract<StoredEvent, { kind: "sorted" }>;
  label?: Verdict;
  labelSource?: "moved" | "group";
};

/**
 * Turn raw events into one row per (install, tab) with the person's "true" verdict:
 *   - If they moved it, the last place they moved it to.
 *   - Otherwise, if they used a group button on it, the group it was in (acting on a whole group accepts it).
 *   - Closing a single tab is NOT a label: people close tabs they've finished reading.
 * Events must be sorted by time.
 */
export function buildRows(events: StoredEvent[]): LabeledRow[] {
  const rows = new Map<string, LabeledRow>();
  for (const e of events) {
    const key = `${e.installId}|${e.url}`;
    let row = rows.get(key);
    if (!row) {
      row = { installId: e.installId, url: e.url };
      rows.set(key, row);
    }
    if (e.kind === "sorted") {
      row.sorted = e; // a re-sort replaces the earlier verdict
      row.label = undefined;
      row.labelSource = undefined;
    } else if (e.kind === "moved") {
      row.label = e.to;
      row.labelSource = "moved";
    } else if (e.how === "group" && e.from !== "error" && row.labelSource !== "moved") {
      row.label = e.from;
      row.labelSource = "group";
    }
  }
  return [...rows.values()];
}
