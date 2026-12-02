// Change this to your deployed app before loading the extension.
// For local testing, use "http://localhost:3000" while `npm run dev` is running.
const API_BASE = "https://tab-bankruptcy.vercel.app/";
const BATCH_SIZE = 20; // must match MAX_TABS on the server
const TRACKING_PARAMS = /^(utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid|ref_src|igshid|si)$/i;

const GROUPS = [
  { key: "read", label: "Read now" },
  { key: "save", label: "Save for later" },
  { key: "close", label: "Close" },
  { key: "error", label: "Check these yourself", hint: "Login pages, apps, PDFs, and sites that block visitors like this one." },
  { key: "pending", label: "Still reading" },
];

const $ = (id) => document.getElementById(id);

/** normalized url -> { key, url, title, tabs: [{ id, windowId }] } */
let entries = new Map();
/** normalized url -> { status: "pending" | "done" | "error", result?, message? } */
const results = new Map();
/** normalized url -> verdict the user picked, overriding the model */
const overrides = new Map();
let running = false;
let clockStart = 0;
let clockFrame = 0;
let lastBatchMs = 0;

// ---------- opt-in feedback logging ----------

const settings = { share: false, installId: "" };
const pendingEvents = [];
let flushTimer = 0;

async function loadSettings() {
  const stored = await chrome.storage.local.get(["share", "installId"]);
  settings.share = stored.share === true;
  settings.installId = stored.installId || crypto.randomUUID();
  if (!stored.installId) await chrome.storage.local.set({ installId: settings.installId });
  $("share").checked = settings.share;
}

$("share").addEventListener("change", (e) => {
  settings.share = e.currentTarget.checked;
  chrome.storage.local.set({ share: settings.share });
  if (!settings.share) pendingEvents.length = 0;
});

function logEvent(event) {
  if (!settings.share) return;
  pendingEvents.push({ ...event, at: new Date().toISOString() });
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flushEvents, 1500);
}

async function flushEvents() {
  clearTimeout(flushTimer);
  if (!settings.share || !pendingEvents.length) return;
  const events = pendingEvents.splice(0, 100);
  try {
    await fetch(`${API_BASE}/api/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ installId: settings.installId, events }),
      keepalive: true,
    });
  } catch {
    // Feedback is best-effort; never get in the way of sorting.
  }
  if (pendingEvents.length) flushTimer = setTimeout(flushEvents, 1500);
}

function modelVerdictFor(key) {
  return results.get(key)?.result?.verdict ?? null;
}

// ---------- tabs ----------

function normalize(raw) {
  try {
    const url = new URL(raw);
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return null;
  }
}

async function loadTabs() {
  const tabs = await chrome.tabs.query({});
  const next = new Map();
  let skipped = 0;
  const windows = new Set();

  for (const tab of tabs) {
    if (!tab.url || !/^https?:/.test(tab.url)) continue;
    if (tab.pinned || tab.audible) {
      skipped++;
      continue;
    }
    const key = normalize(tab.url);
    if (!key) continue;
    windows.add(tab.windowId);
    const existing = next.get(key);
    if (existing) {
      existing.tabs.push({ id: tab.id, windowId: tab.windowId });
    } else {
      next.set(key, { key, url: tab.url, title: tab.title || key, tabs: [{ id: tab.id, windowId: tab.windowId }] });
    }
  }

  entries = next;
  for (const key of [...results.keys()]) {
    if (!entries.has(key)) results.delete(key); // closed since we sorted it
  }
  for (const key of [...overrides.keys()]) {
    if (!entries.has(key)) overrides.delete(key);
  }

  const total = [...entries.values()].reduce((n, e) => n + e.tabs.length, 0);
  const windowText = windows.size > 1 ? ` across ${windows.size} windows` : "";
  const skippedText = skipped ? ` (${skipped} pinned or playing audio, left alone)` : "";
  $("count").textContent = total
    ? `You have ${total} tab${total === 1 ? "" : "s"} open${windowText}${skippedText}.`
    : "No regular web tabs open. Nothing to sort.";

  const duplicates = [...entries.values()].reduce((n, e) => n + e.tabs.length - 1, 0);
  $("duplicates").hidden = duplicates === 0;
  if (duplicates) {
    $("duplicates-text").textContent = `${duplicates} of them ${duplicates === 1 ? "is a duplicate" : "are duplicates"} of another open tab.`;
    resetConfirm($("close-duplicates"), `Close ${duplicates} duplicate${duplicates === 1 ? "" : "s"}`);
  }
  $("sort").disabled = running || entries.size === 0;
  render();
}

async function closeTabs(ids) {
  await Promise.allSettled(ids.map((id) => chrome.tabs.remove(id)));
}

async function focusTab(entry) {
  const tab = entry.tabs[0];
  try {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } catch {
    await loadTabs(); // it was closed elsewhere
  }
}

// ---------- confirm-before-acting buttons ----------

function resetConfirm(button, label) {
  button.dataset.confirm = "false";
  button.dataset.label = label;
  button.textContent = label;
}

function confirmThen(button, action) {
  if (button.dataset.confirm !== "true") {
    button.dataset.confirm = "true";
    button.textContent = `Confirm: ${button.dataset.label.toLowerCase()}`;
    setTimeout(() => resetConfirm(button, button.dataset.label), 4000);
    return;
  }
  button.disabled = true;
  action().finally(async () => {
    button.disabled = false;
    await loadTabs();
    summarize(lastBatchMs);
  });
}

$("close-duplicates").addEventListener("click", (e) => {
  confirmThen(e.currentTarget, async () => {
    const extras = [...entries.values()].flatMap((entry) => entry.tabs.slice(1).map((t) => t.id));
    await closeTabs(extras);
  });
});

// ---------- clock ----------

function setDisplay(state, ms) {
  const display = $("display");
  display.dataset.state = state;
  if (state === "idle") {
    display.textContent = "Tab bankruptcy";
    return;
  }
  display.textContent = (ms / 1000).toFixed(2);
  const unit = document.createElement("span");
  unit.className = "unit";
  unit.textContent = "s";
  display.append(unit);
}

function startClock() {
  clockStart = performance.now();
  const tick = () => {
    setDisplay("running", performance.now() - clockStart);
    clockFrame = requestAnimationFrame(tick);
  };
  cancelAnimationFrame(clockFrame);
  clockFrame = requestAnimationFrame(tick);
}

function stopClock() {
  cancelAnimationFrame(clockFrame);
  const ms = performance.now() - clockStart;
  setDisplay("stopped", ms);
  return ms;
}

// ---------- sorting ----------

async function sortNextBatch() {
  await loadTabs();
  const queue = [...entries.keys()].filter((key) => !results.has(key) || results.get(key).status === "pending");
  const batch = queue.slice(0, BATCH_SIZE);
  if (!batch.length) return;

  running = true;
  $("sort").disabled = true;
  $("next-batch").hidden = true;
  $("error").hidden = true;
  batch.forEach((key) => results.set(key, { status: "pending" }));
  $("summary").textContent = `Sorting ${batch.length} tabs`;
  render();
  startClock();

  let batchUrls = batch;
  let waiting = 0;
  try {
    const res = await fetch(`${API_BASE}/api/triage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: batch.join("\n"), focus: $("focus").value.trim() }),
    });
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => null);
      throw new Error(data?.error ?? "Couldn't reach the sorting server. Try again in a moment.");
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        const event = JSON.parse(line);
        if (event.type === "start") {
          batchUrls = event.urls.map((u) => normalize(u) ?? u);
        } else if (event.type === "tab") {
          const key = batchUrls[event.index];
          const result = event.result;
          results.set(key, { status: "done", result });
          logEvent({
            kind: "sorted",
            url: key,
            title: result.title,
            site: result.site,
            verdict: result.verdict,
            gist: result.gist,
            reason: result.reason,
            minutes: result.minutes,
            focus: $("focus").value.trim(),
            model: result.model ?? "",
            promptVersion: result.promptVersion ?? "",
            cached: event.cached === true,
          });
          render();
        } else if (event.type === "tab-error") {
          if (event.retryable) {
            // Didn't get a turn with the model: put it back in the queue for the next sort.
            results.delete(batchUrls[event.index]);
            waiting++;
          } else {
            results.set(batchUrls[event.index], { status: "error", message: event.message });
          }
          render();
        } else if (event.type === "error") {
          throw new Error(event.message);
        }
      }
    }
  } catch (e) {
    $("error").textContent = e instanceof Error ? e.message : "Sorting failed. Try again in a moment.";
    $("error").hidden = false;
    for (const key of batch) {
      if (results.get(key)?.status === "pending") results.delete(key);
    }
  } finally {
    const ms = stopClock();
    lastBatchMs = ms;
    running = false;
    $("sort").disabled = false;
    $("sort").textContent = "Sort again";
    await loadTabs();
    summarize(ms);
    if (waiting > 0 && $("error").hidden) {
      $("error").textContent = `${waiting} tab${waiting === 1 ? "" : "s"} didn't get a turn: the free demo can only ask Cerebras a few times a minute. Sort again in about a minute.`;
      $("error").hidden = false;
    }
  }
}

function summarize(lastBatchMs) {
  const sorted = [...results.values()].filter((r) => r.status !== "pending").length;
  const closable = [...entries.values()]
    .filter((e) => groupOf(e) === "close")
    .reduce((n, e) => n + e.tabs.length, 0);
  const remaining = [...entries.keys()].filter((key) => !results.has(key)).length;

  $("summary").textContent = sorted
    ? `Sorted ${sorted} tabs, the last batch in ${(lastBatchMs / 1000).toFixed(1)} seconds. ${
        closable ? `You can close ${closable}.` : "Nothing to close."
      }`
    : "";

  const nextButton = $("next-batch");
  nextButton.hidden = sorted === 0 || remaining === 0;
  nextButton.textContent =
    remaining <= BATCH_SIZE
      ? `Sort the remaining ${remaining} tab${remaining === 1 ? "" : "s"}`
      : `Sort the next ${BATCH_SIZE} of ${remaining} tabs`;
}

$("sort").addEventListener("click", sortNextBatch);
$("next-batch").addEventListener("click", sortNextBatch);

// ---------- rendering ----------

function groupOf(entry) {
  const r = results.get(entry.key);
  if (!r) return null;
  if (r.status !== "pending" && overrides.has(entry.key)) return overrides.get(entry.key);
  if (r.status === "done") return r.result.verdict;
  return r.status;
}

async function bookmarkAndClose(members) {
  const date = new Date().toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  const folder = await chrome.bookmarks.create({ title: `Tab bankruptcy, ${date}` });
  for (const entry of members) {
    const title = results.get(entry.key)?.result?.title || entry.title;
    await chrome.bookmarks.create({ parentId: folder.id, title, url: entry.url });
  }
  await closeTabs(members.flatMap((e) => e.tabs.map((t) => t.id)));
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const MOVE_OPTIONS = [
  { value: "read", label: "Read now" },
  { value: "save", label: "Save for later" },
  { value: "close", label: "Close" },
];

function itemActions(entry, currentGroup) {
  const row = el("div", "item-actions");

  const select = el("select");
  select.setAttribute("aria-label", "Move to");
  if (currentGroup === "error") {
    const placeholder = el("option", null, "Move to");
    placeholder.value = "";
    placeholder.selected = true;
    placeholder.disabled = true;
    select.append(placeholder);
  }
  for (const option of MOVE_OPTIONS) {
    const node = el("option", null, option.label);
    node.value = option.value;
    node.selected = option.value === currentGroup;
    select.append(node);
  }
  select.addEventListener("change", () => {
    logEvent({ kind: "moved", url: entry.key, modelVerdict: modelVerdictFor(entry.key), from: currentGroup, to: select.value });
    overrides.set(entry.key, select.value);
    render();
    summarize(lastBatchMs);
  });

  const close = el("button", "close-one", entry.tabs.length > 1 ? `Close all ${entry.tabs.length}` : "Close tab");
  close.type = "button";
  close.addEventListener("click", async () => {
    close.disabled = true;
    logEvent({ kind: "closed", how: "single", url: entry.key, modelVerdict: modelVerdictFor(entry.key), from: currentGroup });
    await closeTabs(entry.tabs.map((t) => t.id));
    await loadTabs();
    summarize(lastBatchMs);
  });

  row.append(select, close);
  return row;
}

function render() {
  const container = $("groups");
  container.replaceChildren();

  for (const group of GROUPS) {
    const members = [...entries.values()].filter((e) => groupOf(e) === group.key);
    if (!members.length) continue;
    const tabCount = members.reduce((n, e) => n + e.tabs.length, 0);

    const section = el("section", "group");
    section.dataset.group = group.key;

    const head = el("div", "group-head");
    const h2 = el("h2", null, `${group.label} `);
    h2.append(el("span", "count", String(tabCount)));
    head.append(h2);

    if (!running && (group.key === "close" || group.key === "save")) {
      const button = el("button", "action");
      button.type = "button";
      const label =
        group.key === "close"
          ? `Close ${tabCount} tab${tabCount === 1 ? "" : "s"}`
          : `Bookmark and close ${tabCount}`;
      resetConfirm(button, label);
      button.addEventListener("click", () =>
        confirmThen(button, () => {
          for (const entry of members) {
            logEvent({
              kind: group.key === "close" ? "closed" : "bookmarked",
              how: "group",
              url: entry.key,
              modelVerdict: modelVerdictFor(entry.key),
              from: group.key,
            });
          }
          return group.key === "close"
            ? closeTabs(members.flatMap((e) => e.tabs.map((t) => t.id)))
            : bookmarkAndClose(members);
        }),
      );
      head.append(button);
    }
    section.append(head);
    if (group.hint) section.append(el("p", "hint", group.hint));

    const list = el("ul");
    for (const entry of members) {
      const item = el("li");
      const r = results.get(entry.key);
      const title = r?.result?.title || entry.title;
      const link = el("button", "tab-link", title);
      link.type = "button";
      link.title = "Go to this tab";
      link.addEventListener("click", () => focusTab(entry));
      item.append(link);

      if (r?.status === "done") {
        const copies = entry.tabs.length > 1 ? `, open ${entry.tabs.length} times` : "";
        const moved = overrides.has(entry.key) && overrides.get(entry.key) !== r.result.verdict ? ", moved by you" : "";
        item.append(el("p", "meta", `${r.result.site}, ${r.result.minutes} min read${copies}${moved}`));
        item.append(el("p", "gist", r.result.gist));
        if (r.result.reason && !moved) item.append(el("p", "reason", r.result.reason));
      } else if (r?.status === "error") {
        item.append(el("p", "reason", r.message));
      }
      if (r && r.status !== "pending") item.append(itemActions(entry, group.key));
      list.append(item);
    }
    section.append(list);
    container.append(section);
  }
}

// Keep the tab count fresh when you come back to the panel.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushEvents();
  if (document.visibilityState === "visible" && !running) loadTabs();
});

setDisplay("idle", 0);
loadSettings();
loadTabs();
