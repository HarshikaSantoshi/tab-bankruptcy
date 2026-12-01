import { parseHTML } from "linkedom";
import { Readability } from "@mozilla/readability";

export type Extracted = { title: string; site: string; text: string; wordCount: number };

function tidy(text: string): string {
  return text
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Pull the readable article out of a page, falling back to all body text. */
export function extractReadable(html: string, url: string, maxChars = 8000): Extracted {
  const site = new URL(url).hostname.replace(/^www\./, "");
  let title = "";
  let text = "";

  try {
    const { document } = parseHTML(html);
    title = document.title?.trim() ?? "";
    const article = new Readability(document as unknown as Document, { charThreshold: 200 }).parse();
    if (article?.textContent) {
      text = article.textContent;
      if (article.title) title = article.title;
    }
  } catch {
    // Readability can throw on odd markup; the fallback below handles it.
  }

  if (text.trim().length < 200) {
    // Readability mutates the document, so parse a fresh copy for the fallback.
    const { document } = parseHTML(html);
    if (!title) title = document.title?.trim() ?? "";
    document
      .querySelectorAll("script, style, noscript, svg, template, iframe")
      .forEach((el: Element) => el.remove());
    text = document.body?.textContent ?? "";
  }

  const clean = tidy(text);
  const wordCount = clean ? clean.split(/\s+/).length : 0;
  return { title: title || site, site, text: clean.slice(0, maxChars), wordCount };
}
