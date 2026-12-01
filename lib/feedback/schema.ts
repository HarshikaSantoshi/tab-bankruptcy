/**
 * Feedback events from the extension, logged only when the person opts in.
 * Together they say, for each sorted tab, what the model decided and what the
 * person actually did with it, which is the raw material for evals.
 */

export type Group = "read" | "save" | "close" | "error";

export type FeedbackEvent =
  | {
      kind: "sorted";
      at: string;
      url: string;
      title: string;
      site: string;
      verdict: "read" | "save" | "close";
      gist: string;
      reason: string;
      minutes: number;
      focus: string;
      model: string;
      promptVersion: string;
      cached: boolean;
    }
  | { kind: "moved"; at: string; url: string; modelVerdict: string | null; from: Group; to: "read" | "save" | "close" }
  | {
      kind: "closed" | "bookmarked";
      at: string;
      url: string;
      modelVerdict: string | null;
      from: Group;
      how: "single" | "group";
    };

export type StoredEvent = FeedbackEvent & { installId: string; receivedAt: string };

const VERDICTS = new Set(["read", "save", "close"]);
const GROUPS = new Set(["read", "save", "close", "error"]);

function str(value: unknown, max: number): string | null {
  return typeof value === "string" ? value.slice(0, max) : null;
}

/** Validate one event from an untrusted client; returns null if it's malformed. */
export function parseEvent(raw: unknown): FeedbackEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  const url = str(e.url, 2048);
  const at = str(e.at, 40);
  if (!url || !/^https?:\/\//.test(url) || !at || Number.isNaN(Date.parse(at))) return null;
  const modelVerdict = typeof e.modelVerdict === "string" && VERDICTS.has(e.modelVerdict) ? e.modelVerdict : null;

  switch (e.kind) {
    case "sorted": {
      if (typeof e.verdict !== "string" || !VERDICTS.has(e.verdict)) return null;
      return {
        kind: "sorted",
        at,
        url,
        title: str(e.title, 300) ?? "",
        site: str(e.site, 200) ?? "",
        verdict: e.verdict as "read" | "save" | "close",
        gist: str(e.gist, 300) ?? "",
        reason: str(e.reason, 150) ?? "",
        minutes: typeof e.minutes === "number" ? Math.max(0, Math.round(e.minutes)) : 0,
        focus: str(e.focus, 200) ?? "",
        model: str(e.model, 100) ?? "",
        promptVersion: str(e.promptVersion, 40) ?? "",
        cached: e.cached === true,
      };
    }
    case "moved": {
      if (typeof e.from !== "string" || !GROUPS.has(e.from)) return null;
      if (typeof e.to !== "string" || !VERDICTS.has(e.to)) return null;
      return { kind: "moved", at, url, modelVerdict, from: e.from as Group, to: e.to as "read" | "save" | "close" };
    }
    case "closed":
    case "bookmarked": {
      if (typeof e.from !== "string" || !GROUPS.has(e.from)) return null;
      if (e.how !== "single" && e.how !== "group") return null;
      return { kind: e.kind, at, url, modelVerdict, from: e.from as Group, how: e.how };
    }
    default:
      return null;
  }
}
