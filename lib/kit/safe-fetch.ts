import { lookup } from "node:dns/promises";
import net from "node:net";

/**
 * Fetch a URL a stranger typed in, without letting them use our server to
 * reach private networks (cloud metadata, localhost, internal services).
 * Every redirect hop is re-checked. A determined attacker could still try
 * DNS rebinding between our check and the fetch; for a demo that only returns
 * summarized text, this level of protection is reasonable.
 */

export class SafeFetchError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

const MAX_REDIRECTS = 3;

function isPrivateIPv4(ip: string): boolean {
  const [a, b, c] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function isPrivateIPv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === "::" || lower === "::1") return true;
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIPv4(mapped[1]);
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(lower);
}

export function isBlockedAddress(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) return isPrivateIPv4(ip);
  if (version === 6) return isPrivateIPv6(ip);
  return true;
}

async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SafeFetchError("That doesn't look like a web address. Check the link and try again.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SafeFetchError("Only http and https links can be explained.");
  }
  if (url.username || url.password) {
    throw new SafeFetchError("Links with a username or password in them can't be fetched.");
  }
  if (url.port && url.port !== "80" && url.port !== "443") {
    throw new SafeFetchError("Links with a custom port can't be fetched.");
  }

  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new SafeFetchError("That address points to a private network, so it can't be fetched.");
  }

  let addresses: { address: string }[];
  if (net.isIP(host)) {
    addresses = [{ address: host }];
  } else {
    try {
      addresses = await lookup(host, { all: true });
    } catch {
      throw new SafeFetchError("Couldn't find that website. Check the address.");
    }
  }
  if (addresses.length === 0 || addresses.some((a) => isBlockedAddress(a.address))) {
    throw new SafeFetchError("That address points to a private network, so it can't be fetched.");
  }
  return url;
}

export type FetchedPage = { url: string; html: string };

export async function safeFetchHtml(
  raw: string,
  { timeoutMs = 8000, maxBytes = 2_000_000 }: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<FetchedPage> {
  const signal = AbortSignal.timeout(timeoutMs);
  let current = await assertPublicUrl(raw);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: Response;
    try {
      res = await fetch(current, {
        redirect: "manual",
        signal,
        headers: {
          "User-Agent": "GistBot/1.0 (+explains pages on request)",
          Accept: "text/html,application/xhtml+xml,text/plain;q=0.9",
        },
      });
    } catch {
      throw new SafeFetchError("That page took too long to respond or refused the connection.", 502);
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) throw new SafeFetchError("That page redirected without saying where to.", 502);
      current = await assertPublicUrl(new URL(location, current).toString());
      continue;
    }

    if (!res.ok) {
      throw new SafeFetchError(`That page returned an error (${res.status}).`, 502);
    }

    const type = res.headers.get("content-type") ?? "";
    if (!type.includes("html") && !type.includes("text/plain")) {
      throw new SafeFetchError("That link isn't a web page (it may be a PDF, image, or download).", 415);
    }

    return { url: current.toString(), html: await readCapped(res, maxBytes) };
  }

  throw new SafeFetchError("That page redirected too many times.", 502);
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      break; // keep what we have; the start of a page is the useful part
    }
    chunks.push(value);
  }
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
}
