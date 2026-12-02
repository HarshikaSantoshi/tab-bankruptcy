# Tab Bankruptcy

Paste every tab you have open, or let the Chrome extension read them for you. Each tab gets a one-line summary, a read time, and a verdict: read now, save for later, or close. Then the extension closes the ones you don't need.

Day 1 of my December build-in-public challenge, built on [Cerebras](https://www.cerebras.ai/) inference.

**Try it:** https://tab-bankruptcy.vercel.app/

## The problem

I treat open tabs like a to-do list I never get to. Every few weeks I'm sitting on 60 of them across three windows, and I can't close any because I don't remember what half of them are or why I opened them. Asking an AI to summarize them one at a time is slower than just closing the window, so I wanted to see if a fast enough model could sort the whole pile before I lost interest.

## How to use it

**On Chrome (best):** install the extension (see below), click its icon, and hit **Sort my tabs**. It reads your open tabs directly, flags duplicates right away, and lets you act on the results:

- **Close N tabs** closes everything in the Close pile.
- **Bookmark and close N** saves the "Save for later" pile into a dated bookmarks folder, then closes those tabs.
- **Close duplicates** keeps one copy of each page.
- Every tab has a **Move to** menu and its own **Close tab** link, so you can fix anything it got wrong.

Pinned tabs and tabs playing audio are never touched, and group actions ask you to confirm first.

**On iPhone or any browser:** copy your tab links and paste them on the website. In Safari on iPhone, move your tabs into a tab group, press and hold the group, and choose **Copy Links**.

## Demo numbers

| Run | Tabs | Time | Notes |
|---|---|---|---|
| First version, one request per tab | 11 | 121.9 s | Hit the free tier's limit of 5 requests a minute, then waited 60 s twice |
| Batched, 10 tabs per request | 11 | 0.8 s model time | 2 requests in parallel (780 ms and 499 ms), about 7,700 tokens |
| My real tabs, live site | 20 | 2.6 s end to end | Fetching pages plus sorting; 10 of 20 marked safe to close |

Model: `gpt-oss-120b` on Cerebras with low reasoning effort. The batching numbers come from `npm run bench`.

The biggest lesson was the first row. Cerebras answered each tab in about 0.4 seconds, but the free tier allows 5 requests a minute, so the app spent almost all of its time waiting. Sending 10 tabs per request turned a 20-tab sort into 2 requests and took it from two minutes to a few seconds.

## How it works

```mermaid
flowchart LR
  A[Tabs: extension or paste] --> B[Pull out links, drop duplicates and tracking junk]
  B --> C[Rate limit + daily budget]
  C --> D{Cached?}
  D -- yes --> G[Result]
  D -- no --> E[Fetch pages in parallel + extract text]
  E --> F[Cerebras: 10 tabs per request, JSON verdicts]
  F --> G
  G --> H[Streams into Read / Save / Close]
```

- **Next.js on Vercel**, one page and one API route that streams each verdict as it's ready.
- **Link cleanup:** finds links in whatever you paste, strips `utm_` and similar tracking parameters, and removes duplicates.
- **Batched sorting:** up to 20 tabs per run. Pages are fetched in parallel, reduced to readable text, and sent to Cerebras 10 at a time with the first 2,500 characters of each. Read time comes from the full page's word count, not the model's guess.
- **Safe fetching:** links people type are checked so the server can't be pointed at private networks, redirects are re-checked, and pages are capped at 1.5 MB and 8 seconds.
- **Optional focus:** tell it what you're working on this week and verdicts lean toward what helps with that.
- **Built to survive a launch on a free tier (Upstash Redis):** 5 runs per visitor per hour, a 24-hour cache per link (popular pages are free and instant for everyone after the first visitor), a shared counter that keeps the whole demo under Cerebras's per-minute limit, and a daily token budget. When the demo is busy, tabs land in "Waiting on Cerebras" with a retry button instead of failing.

## Measuring the verdicts

The extension has an opt-in toggle, off by default, that logs what the model decided for each tab and what I actually did: moved it to another group, accepted a whole group, or closed it on its own. Events are tied to a random install ID, not a name or account.

```bash
npm run feedback
```

This prints how often the model agreed with people, a table of what the model said versus what people chose, and a breakdown by prompt version. It also writes `feedback-dataset.jsonl`, ready to load into LangSmith as an eval dataset.

A tab's label is where the person moved it, or the group it was in if they acted on the whole group. Closing a single tab doesn't count, since people close tabs they've finished reading.

## What I'd change

- Job boards and other JavaScript-heavy pages: the server only sees the page before scripts run, so a job posting can come back as its footer. Having the extension read the text from the open tab would fix this.
- The reasons still lean on length ("brief overview") more than on why something is worth reading. The feedback logs will show whether a prompt change actually helps.
- PDFs currently land in "Check these yourself."

## Install the Chrome extension

Until it's on the Chrome Web Store:

1. Download this repo (green **Code** button, then **Download ZIP**) and unzip it.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the `extension` folder.
4. Pin Tab Bankruptcy from the puzzle-piece menu and click its icon to open the side panel.

The extension sends tab addresses to the same server the website uses. It never reads page contents from your browser or anything behind your logins.

## Run it yourself

```bash
npm install
cp .env.example .env.local   # on Windows: copy .env.example .env.local
npm run dev
```

Add your Cerebras key to `.env.local`. Without Upstash keys the app still runs locally; rate limits, caching, and the budget just switch off. All the limits live in `.env.example` with notes on how they map to Cerebras's free tier.
