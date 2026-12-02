"use client";

import { type FormEvent, useEffect, useRef, useState } from "react";

type Verdict = "read" | "save" | "close";

type TabResult = {
  url: string;
  title: string;
  site: string;
  gist: string;
  verdict: Verdict;
  reason: string;
  minutes: number;
  ms: number;
  tokens: number;
};

type StreamEvent =
  | { type: "start"; urls: string[]; found: number; duplicates: number; capped: boolean }
  | { type: "tab"; index: number; result: TabResult; cached: boolean }
  | { type: "tab-error"; index: number; url: string; message: string; retryable?: boolean }
  | { type: "done"; totalMs: number }
  | { type: "error"; message: string };

type Tab =
  | { status: "pending"; url: string }
  | { status: "done"; url: string; result: TabResult; cached: boolean }
  | { status: "error"; url: string; message: string }
  | { status: "busy"; url: string; message: string };

type Phase = "idle" | "running" | "done" | "error";

const SAMPLE_TABS = `https://en.wikipedia.org/wiki/Pomodoro_Technique
https://arxiv.org/abs/1706.03762
https://www.paulgraham.com/greatwork.html
https://github.com/trending
https://developer.mozilla.org/en-US/docs/Web/HTTP/Caching
https://news.ycombinator.com/
https://en.wikipedia.org/wiki/Resin_casting
https://simonwillison.net/
https://www.paulgraham.com/hwh.html
https://arxiv.org/abs/2005.14165
https://github.com/vercel/next.js
https://en.wikipedia.org/wiki/Pomodoro_Technique?utm_source=twitter`;

type GroupKey = Verdict | "error" | "pending" | "busy";

const GROUPS: { key: GroupKey; label: string; hint?: string }[] = [
  { key: "read", label: "Read now" },
  { key: "save", label: "Save for later" },
  { key: "close", label: "Close" },
  {
    key: "busy",
    label: "Waiting on Cerebras",
    hint: "This free demo can only ask Cerebras a few times a minute, so these didn't get a turn.",
  },
  { key: "error", label: "Check these yourself", hint: "Login pages, apps, PDFs, and sites that block visitors like this one." },
  { key: "pending", label: "Still reading" },
];

const REPO_URL = process.env.NEXT_PUBLIC_REPO_URL;

export default function Home() {
  const [text, setText] = useState("");
  const [focus, setFocus] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [found, setFound] = useState(0);
  const [duplicates, setDuplicates] = useState(0);
  const [capped, setCapped] = useState(false);
  const [error, setError] = useState("");
  const [elapsed, setElapsed] = useState(0);
  const [copied, setCopied] = useState(false);
  const [hint, setHint] = useState("");

  const abortRef = useRef<AbortController | null>(null);
  const startRef = useRef(0);
  const frameRef = useRef(0);
  const runningRef = useRef(false);
  const tabsRef = useRef<Tab[]>([]);
  const indexMapRef = useRef<number[]>([]); // server index -> position in our list
  const mergeRef = useRef(false);

  function updateTabs(update: (prev: Tab[]) => Tab[]) {
    setTabs((prev) => {
      const next = update(prev);
      tabsRef.current = next;
      return next;
    });
  }

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      cancelAnimationFrame(frameRef.current);
    };
  }, []);

  function startClock() {
    cancelAnimationFrame(frameRef.current);
    startRef.current = performance.now();
    runningRef.current = true;
    const tick = () => {
      if (!runningRef.current) return;
      setElapsed(performance.now() - startRef.current);
      frameRef.current = requestAnimationFrame(tick);
    };
    frameRef.current = requestAnimationFrame(tick);
  }

  function stopClock() {
    if (!runningRef.current) return;
    runningRef.current = false;
    cancelAnimationFrame(frameRef.current);
    setElapsed(performance.now() - startRef.current);
  }

  function handleEvent(event: StreamEvent) {
    switch (event.type) {
      case "start":
        if (mergeRef.current) {
          indexMapRef.current = event.urls.map((url) => tabsRef.current.findIndex((t) => t.url === url));
          const positions = new Set(indexMapRef.current);
          updateTabs((prev) => prev.map((t, i) => (positions.has(i) ? { status: "pending", url: t.url } : t)));
        } else {
          indexMapRef.current = event.urls.map((_, i) => i);
          updateTabs(() => event.urls.map((url) => ({ status: "pending", url })));
          setFound(event.found);
          setDuplicates(event.duplicates);
          setCapped(event.capped);
        }
        break;
      case "tab": {
        const at = indexMapRef.current[event.index];
        updateTabs((prev) =>
          prev.map((t, i) => (i === at ? { status: "done", url: t.url, result: event.result, cached: event.cached } : t)),
        );
        break;
      }
      case "tab-error": {
        const at = indexMapRef.current[event.index];
        const status = event.retryable ? "busy" : "error";
        updateTabs((prev) => prev.map((t, i) => (i === at ? { status, url: t.url, message: event.message } : t)));
        break;
      }
      case "done":
        stopClock();
        setPhase("done");
        break;
      case "error":
        stopClock();
        setError(event.message);
        setPhase("error");
        break;
    }
  }

  async function sortTabs(input: string, merge = false) {
    if (!input.trim()) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    mergeRef.current = merge;

    setPhase("running");
    if (!merge) updateTabs(() => []);
    setError("");
    setCopied(false);
    startClock();

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: input, focus }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? "Couldn't sort those tabs. Try again in a moment.");
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) handleEvent(JSON.parse(line) as StreamEvent);
        }
      }
      stopClock();
      setPhase((p) => (p === "running" ? "done" : p));
    } catch (e) {
      if (controller.signal.aborted) return;
      stopClock();
      setError(e instanceof Error ? e.message : "Couldn't sort those tabs. Try again in a moment.");
      setPhase("error");
    }
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!text.trim()) {
      setHint(
        "Paste your tab links into the box first. Websites can't see your other tabs, so on Chrome the extension reads them for you, and on iPhone you can copy a tab group's links in Safari.",
      );
      return;
    }
    setHint("");
    void sortTabs(text);
  }

  function trySample() {
    setHint("");
    setText(SAMPLE_TABS);
    void sortTabs(SAMPLE_TABS);
  }

  function retryWaiting() {
    const waiting = tabs.filter((t) => t.status === "busy").map((t) => t.url);
    if (waiting.length) void sortTabs(waiting.join("\n"), true);
  }

  function groupOf(tab: Tab): GroupKey {
    if (tab.status === "done") return tab.result.verdict;
    return tab.status;
  }

  async function copyList() {
    const lines: string[] = [];
    for (const group of GROUPS) {
      if (group.key === "pending" || group.key === "busy") continue;
      const members = tabs.filter((t) => groupOf(t) === group.key);
      if (!members.length) continue;
      lines.push(group.label);
      for (const t of members) {
        lines.push(t.status === "done" ? `- ${t.result.title}: ${t.url}` : `- ${t.url}`);
      }
      lines.push("");
    }
    try {
      await navigator.clipboard.writeText(lines.join("\n").trim());
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  const busy = phase === "running";
  const finished = tabs.filter((t) => t.status !== "pending").length;
  const closeCount = tabs.filter((t) => groupOf(t) === "close").length;
  const waitingCount = tabs.filter((t) => t.status === "busy").length;

  return (
    <main className="page">
      <h1 className="display" data-state={phase === "idle" ? "idle" : busy ? "running" : "stopped"}>
        {phase === "idle" ? (
          "Tab bankruptcy"
        ) : (
          <>
            {(elapsed / 1000).toFixed(2)}
            <span className="unit">s</span>
            <span className="sr-only">{busy ? " elapsed" : " total"}</span>
          </>
        )}
      </h1>

      <p className="lede">
        Paste every tab you have open. Each one gets a one-line summary and a verdict: read now, save for later, or
        close.
      </p>

      <form className="ask" onSubmit={onSubmit}>
        <label htmlFor="tabs" className="sr-only">
          Your tabs
        </label>
        <textarea
          id="tabs"
          rows={6}
          spellCheck={false}
          placeholder="Paste your tabs here. Anything with links in it works."
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            if (hint) setHint("");
          }}
        />
        <div className="ask-row">
          <label htmlFor="focus" className="sr-only">
            What you&rsquo;re focused on this week (optional)
          </label>
          <input
            id="focus"
            type="text"
            maxLength={200}
            placeholder="What are you focused on this week? (optional)"
            value={focus}
            onChange={(e) => setFocus(e.target.value)}
          />
          <button type="submit" disabled={busy}>
            {busy ? "Sorting" : "Sort my tabs"}
          </button>
        </div>
      </form>

      {hint && (
        <p className="hint" role="status">
          {hint}
        </p>
      )}

      <p className="sample">
        No tabs handy?{" "}
        <button type="button" onClick={trySample} disabled={busy}>
          Try a sample pile
        </button>
      </p>
      {REPO_URL && (
        <p className="sample">
          On Chrome? <a href={`${REPO_URL}#install-the-chrome-extension`}>The extension</a> reads your open tabs and
          closes the ones you don&rsquo;t need.
        </p>
      )}

      <section className="result" aria-live="polite" aria-busy={busy}>
        {phase === "error" && <p className="error">{error}</p>}

        {tabs.length > 0 && (
          <div className="summary">
            {busy ? (
              <p>
                Sorted {finished} of {tabs.length} tabs
              </p>
            ) : (
              <p>
                Sorted {waitingCount ? `${tabs.length - waitingCount} of ${tabs.length}` : tabs.length} tabs in{" "}
                {(elapsed / 1000).toFixed(1)} seconds.{" "}
                {closeCount > 0 ? `You can close ${closeCount} of them.` : "Nothing to close, nice."}
              </p>
            )}
            {(duplicates > 0 || capped) && (
              <p className="note">
                {duplicates > 0 && `Removed ${duplicates} duplicate${duplicates === 1 ? "" : "s"}. `}
                {capped && `Only the first ${tabs.length} of ${found} links were sorted.`}
              </p>
            )}
            {phase === "done" && (
              <button type="button" className="copy" onClick={copyList}>
                {copied ? "Copied" : "Copy the sorted list"}
              </button>
            )}
          </div>
        )}

        {GROUPS.map((group) => {
          const members = tabs.filter((t) => groupOf(t) === group.key);
          if (!members.length) return null;
          return (
            <section key={group.key} className="group" data-group={group.key}>
              <h2>
                {group.label} <span className="count">{members.length}</span>
              </h2>
              {group.hint && <p className="note">{group.hint}</p>}
              {group.key === "busy" && !busy && (
                <button type="button" className="copy" onClick={retryWaiting}>
                  Try these again
                </button>
              )}
              <ul>
                {members.map((t) => (
                  <li key={t.url}>
                    {t.status === "done" ? (
                      <>
                        <a href={t.url} target="_blank" rel="noreferrer">
                          {t.result.title}
                        </a>
                        <p className="meta">
                          {t.result.site}, {t.result.minutes} min read
                        </p>
                        <p className="tab-gist">{t.result.gist}</p>
                        {t.result.reason && <p className="reason">{t.result.reason}</p>}
                      </>
                    ) : (
                      <>
                        <a href={t.url} target="_blank" rel="noreferrer" className="raw">
                          {t.url}
                        </a>
                        {(t.status === "error" || t.status === "busy") && <p className="reason">{t.message}</p>}
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </section>

      <footer className="footer">
        Runs on Cerebras inference. Pages are read once to sort them and never stored beyond a 24-hour cache of the
        summaries.{" "}
        {REPO_URL && (
          <>
            Source on <a href={REPO_URL}>GitHub</a>.
          </>
        )}
      </footer>
    </main>
  );
}
