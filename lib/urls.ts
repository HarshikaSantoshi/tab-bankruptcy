const URL_PATTERN = /https?:\/\/[^\s<>"'`]+/gi;
const TRACKING_PARAMS = /^(utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid|ref_src|igshid|si)$/i;

/** Drop punctuation that ends a sentence, but keep a closing ")" that belongs to the URL (Wikipedia). */
function trimTrailingPunctuation(raw: string): string {
  let url = raw.replace(/[.,;:!?\]}>'"]+$/, "");
  while (url.endsWith(")") && (url.match(/\(/g) ?? []).length < (url.match(/\)/g) ?? []).length) {
    url = url.slice(0, -1).replace(/[.,;:!?\]}>'"]+$/, "");
  }
  return url;
}

/**
 * Pull every link out of whatever people paste (a tab list, a bookmarks
 * export, a messy note), strip tracking junk, and drop duplicates.
 */
export function extractUrls(text: string): { urls: string[]; duplicates: number } {
  const found = text.match(URL_PATTERN) ?? [];
  const seen = new Set<string>();
  const urls: string[] = [];
  let duplicates = 0;

  for (const raw of found) {
    const trimmed = trimTrailingPunctuation(raw);
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      continue;
    }
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key);
    }
    const normalized = url.toString();
    if (seen.has(normalized)) {
      duplicates++;
      continue;
    }
    seen.add(normalized);
    urls.push(normalized);
  }
  return { urls, duplicates };
}
