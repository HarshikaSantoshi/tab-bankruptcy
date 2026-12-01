# Tab bankruptcy

Paste every tab you have open. Each one gets a one-line summary, a read time, and a verdict: read now, save for later, or close. Day 1 of my December build-in-public challenge, built on [Cerebras](https://www.cerebras.ai/) inference.

**Try it:** <your-vercel-url>

## The problem

<!-- Write this in your own words. Starter: -->
I keep tabs open as a to-do list I never get to. Every few weeks I have 40+ of them, and I can't close any because I don't remember what half of them are. Summarizing them one at a time with an AI is slower than just closing the window, so I wanted to see if a fast enough model could sort the whole pile before I lost interest.

## Demo

![Sorting a pile of tabs](./demo.gif)

## How it works

```mermaid
flowchart LR
  A[Paste tabs] --> B[Pull out links, drop duplicates and tracking junk]
  B --> C[Rate limit + daily budget]
  C --> D{Cached?}
  D -- yes --> G[Result]
  D -- no --> E[Safe fetch + extract text]
  E --> F[Cerebras: gist + verdict as JSON]
  F --> G
  G --> H[Streams into Read / Save / Close]
```

- **Next.js on Vercel**, one page and one API route that streams results as each tab finishes.
- **Link cleanup:** finds links in whatever you paste, strips `utm_` and similar tracking parameters, and removes duplicates (people have a lot of duplicate tabs).
- **Batched sorting:** up to 20 tabs per run. Pages are fetched in parallel and safely (private network addresses blocked, 8-second timeout, 1.5 MB cap) and reduced to readable text. Then 10 tabs at a time go to Cerebras (`gpt-oss-120b`, low reasoning effort) in a single request, with the first 2,500 characters of each page, and come back as a gist and verdict per tab. Read time is calculated from the full page's word count, not guessed by the model.
- **Built for the free tier:** Cerebras's trial allows 5 requests a minute for this model, so batching turns a 20-tab run into 2 requests, and a shared counter keeps the whole demo under that limit. Tabs that don't get a turn land in "Waiting on Cerebras" with a retry button instead of failing.
- **Optional focus:** tell it what you're working on this week and verdicts lean toward what helps with that.
- **Traffic kit (Upstash Redis):** 5 runs per visitor per hour, a 24-hour cache per link (popular pages are free and instant for everyone after the first visitor), and a daily token budget that pauses the demo instead of running up a bill.

## Results

Same tabs, same prompt, model time only (pages fetched once beforehand). Generated with `npm run bench`.

<!-- Paste the table from the benchmark here -->

| Provider | Tabs sorted | Whole pile | Median per tab | Failed |
|---|---|---|---|---|

## What I'd change

<!-- Fill in after launch. Ideas to react to: -->
- A browser extension, so you don't have to copy your tabs out first, and it can close the ones you mark.
- PDFs and pages that need JavaScript to load currently land in "check these yourself."
- Verdicts know nothing about you beyond the focus box. Learning what you actually end up reading would make them much better.

## Chrome extension

The extension reads your open tabs directly, so there's nothing to paste, and it can act on the results: close everything in "Close", bookmark the "Save for later" pile into a dated folder and close those, and close duplicate tabs. Pinned tabs and tabs playing audio are never touched, and every close asks you to confirm first.

To install it before it's on the Chrome Web Store:

1. Download this repo and unzip it.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `extension` folder.
4. Click the Tab Bankruptcy icon in your toolbar to open the side panel.

The extension sends tab addresses to the same server the website uses; it never reads page contents from your browser or anything behind your logins.

## Measuring the verdicts

The extension has an opt-in toggle (off by default) that logs what the model decided for each tab and what the person actually did: moved it to another group, accepted a whole group with "Close N tabs" or "Bookmark and close", or closed it on its own. Events go to `/api/feedback`, are tied to a random install ID, and are kept for 120 days.

```bash
npm run feedback        # last 30 days
npm run feedback -- 90  # last 90 days
```

This prints how often the model agreed with people and a confusion table (what the model said vs. what people chose), broken down by model and prompt version. It also writes `feedback-dataset.jsonl`, one labeled row per tab in the inputs/outputs/metadata shape LangSmith datasets expect.

A tab's label is where the person moved it, or the group it was in if they acted on the whole group. Closing a single tab doesn't count as a label, since people close tabs they've finished reading. `PROMPT_VERSION` in `lib/triage.ts` is stamped on every verdict, so bump it whenever the prompt changes.

## Run it yourself

```bash
npm install
cp .env.example .env.local   # add CEREBRAS_API_KEY at minimum
npm run dev
```

Without Upstash keys the app still runs locally; rate limits, caching, and the budget just switch off.
