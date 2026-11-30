/**
 * Pure helpers for the Web search and Fetch page custom blocks: HTML-to-text extraction, URL
 * picking and search result formatting. No network and no Node APIs, so this module stays
 * browser-safe; the guarded transport lives in provider.ts.
 */

import type { CustomAction } from "./types";

/** Custom actions that may carry a memory-only API key: HTTP API blocks and Brave web search. */
export function actionTakesApiKey(action: CustomAction): boolean {
  return action.kind === "http" || (action.kind === "search" && action.provider === "brave");
}

export const FETCH_DEFAULT_MAX_CHARS = 20_000;
export const FETCH_MIN_MAX_CHARS = 500;
export const FETCH_MAX_MAX_CHARS = 100_000;
export const FETCH_MAX_REDIRECTS = 3;
export const SEARCH_DEFAULT_COUNT = 5;
export const SEARCH_MAX_COUNT = 10;
export const SEARCH_QUERY_CHARS = 400;
export const WEB_TEMPLATE_CHARS = 2048;
export const BRAVE_SEARCH_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", ndash: "–", mdash: "—",
  hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«", raquo: "»",
  copy: "©", reg: "®", trade: "™", middot: "·", bull: "•", deg: "°", times: "×", divide: "÷",
  euro: "€", pound: "£", yen: "¥", cent: "¢", sect: "§", para: "¶", shy: "",
};

/** Decodes numeric and common named HTML entities; unknown entities are left as written. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (match, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "�";
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/** Removes tags from a short fragment (titles, snippets). Input is capped first so the scan stays cheap. */
function stripTags(html: string, cap = 4000): string {
  return decodeEntities(html.slice(0, cap).replace(/<[^<>]{0,2000}>/g, "")).replace(/\s+/g, " ").trim();
}

function attribute(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? "") : undefined;
}

function absoluteLink(href: string, base: string): string | undefined {
  try {
    const url = new URL(href.trim(), base);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    url.hash = "";
    return url.href;
  } catch {
    return undefined;
  }
}

/** Page title from <title>, falling back to the first <h1>. */
export function extractTitle(html: string): string {
  const lower = html.toLowerCase();
  const inner = (name: string) => {
    const open = lower.indexOf(`<${name}`);
    if (open < 0) return undefined;
    const start = lower.indexOf(">", open);
    const end = start < 0 ? -1 : lower.indexOf(`</${name}`, start);
    return end < 0 ? undefined : html.slice(start + 1, end);
  };
  return stripTags(inner("title") ?? inner("h1") ?? "").slice(0, 300);
}

/** Elements whose content is raw text in HTML: skipped wholesale up to the matching end tag. */
const RAW_TEXT = new Set(["script", "style", "noscript", "textarea", "title", "xmp", "iframe", "noembed", "noframes"]);
/** Elements whose content is page chrome or non-text: skipped, including nested markup. */
const SKIPPED = new Set(["svg", "math", "template", "object", "canvas", "nav", "footer", "aside", "button", "select", "dialog", "head"]);
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const BLOCK = new Set(["p", "div", "section", "article", "main", "header", "ul", "ol", "table", "tr", "blockquote", "pre", "figure",
  "figcaption", "dl", "dt", "dd", "hr", "address", "details", "summary", "form", "fieldset", "body", "caption"]);

/** End of a tag starting at `start` ("<"), honouring quoted attribute values for a bounded distance. */
function tagEnd(html: string, start: number): number {
  let quote = "";
  const limit = Math.min(html.length, start + 4096);
  for (let i = start + 1; i < limit; i++) {
    const char = html[i];
    if (quote) { if (char === quote) quote = ""; }
    else if (char === "\"" || char === "'") quote = char;
    else if (char === ">") return i;
  }
  return html.indexOf(">", start + 1);
}

/** Converts one HTML region to text with a single left-to-right scan (no backtracking regular expressions). */
function convertRegion(html: string, lower: string, from: number, to: number, baseUrl: string): string {
  const out: string[] = [];
  const skipDepth = new Map<string, number>();
  let skipping = 0;
  let pre = 0;
  let link: { href?: string; start: number } | undefined;
  const recount = () => { skipping = 0; for (const depth of skipDepth.values()) skipping += depth; };
  const emitText = (raw: string) => {
    if (skipping || !raw) return;
    const decoded = decodeEntities(raw);
    out.push(pre ? decoded : decoded.replace(/\s+/g, " "));
  };
  let i = from;
  while (i < to) {
    const lt = html.indexOf("<", i);
    if (lt < 0 || lt >= to) { emitText(html.slice(i, to)); break; }
    emitText(html.slice(i, lt));
    if (lower.startsWith("<!--", lt)) {
      const close = lower.indexOf("-->", lt + 4);
      i = close < 0 || close >= to ? to : close + 3;
      continue;
    }
    if (!/[a-zA-Z/!?]/.test(html[lt + 1] ?? "")) { emitText("<"); i = lt + 1; continue; }
    const end = tagEnd(html, lt);
    if (end < 0 || end >= to) break;
    const tag = html.slice(lt + 1, end);
    i = end + 1;
    const match = /^(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(tag);
    if (!match) continue; // <!doctype>, <?xml?>, stray </>
    const closing = match[1] === "/";
    const name = match[2].toLowerCase();
    const selfClosing = tag.endsWith("/") || VOID.has(name);
    if (!closing && RAW_TEXT.has(name)) {
      if (selfClosing && name !== "script") continue;
      // Never interpreted: skip to the matching end tag, or drop the rest when it is unclosed.
      const close = lower.indexOf(`</${name}`, i);
      if (close < 0 || close >= to) break;
      const closeEnd = lower.indexOf(">", close);
      i = closeEnd < 0 || closeEnd >= to ? to : closeEnd + 1;
      continue;
    }
    if (SKIPPED.has(name)) {
      if (selfClosing) continue;
      const depth = (skipDepth.get(name) ?? 0) + (closing ? -1 : 1);
      if (depth > 0) skipDepth.set(name, depth); else skipDepth.delete(name);
      recount();
      continue;
    }
    // The end tag of <head> may be omitted; <body> always ends it.
    if (name === "body" && !closing && skipDepth.has("head")) { skipDepth.delete("head"); recount(); }
    if (skipping) continue;
    if (name === "a") {
      if (!closing) {
        const href = attribute(` ${tag.slice(1)}`, "href");
        link = { href: href === undefined || href.trim().startsWith("#") ? undefined : absoluteLink(href, baseUrl), start: out.length };
      } else if (link) {
        const label = out.slice(link.start).join("").replace(/\s+/g, " ").trim();
        if (label && link.href && link.href !== label) out.push(` (${link.href})`);
        link = undefined;
      }
      continue;
    }
    const heading = /^h([1-6])$/.exec(name);
    if (heading) { out.push(closing ? "\n\n" : `\n\n${"#".repeat(Number(heading[1]))} `); continue; }
    if (name === "li") { if (!closing) out.push("\n- "); continue; }
    if (name === "br") { out.push("\n"); continue; }
    if (name === "td" || name === "th") { out.push(" "); continue; }
    if (name === "pre" && !selfClosing) pre = Math.max(0, pre + (closing ? -1 : 1));
    if (BLOCK.has(name)) out.push("\n\n");
  }
  return out.join("")
    .replace(/[\t\f\v\r  ]+/g, " ")
    .split("\n").map((line) => line.trim()).join("\n")
    .replace(/^(?:#{1,6}|-)$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Converts HTML to readable text. Scripts are never executed: the markup is only scanned, once,
 * left to right. Scripts, styles, navigation and other chrome are dropped; headings become
 * markdown headings, list items become "- " lines, and links become "text (absolute url)".
 * When the page has a substantial <main> (or <article>) region, only that region is used.
 */
export function htmlToText(html: string, baseUrl: string): string {
  const lower = html.toLowerCase();
  for (const name of ["main", "article"]) {
    const open = lower.indexOf(`<${name}`);
    const close = lower.lastIndexOf(`</${name}`);
    if (open >= 0 && close > open && /[\s>/]/.test(lower[open + name.length + 1] ?? "")) {
      const region = convertRegion(html, lower, open, close, baseUrl);
      if (region.length > 200) return region;
    }
  }
  return convertRegion(html, lower, 0, html.length, baseUrl);
}

/** The URL a Fetch page block requests: the whole rendered text if it is a URL, otherwise its first http(s) URL. */
export function pickUrl(rendered: string): string | undefined {
  const trimmed = rendered.trim();
  if (/^https?:\/\/\S+$/i.test(trimmed)) return trimmed;
  return /https?:\/\/[^\s<>"'`)\]]+/i.exec(trimmed)?.[0]?.replace(/[.,;:!?]+$/, "");
}

/** Truncates to maxChars and appends an explicit note so downstream steps know text is missing. */
export function truncateWithNote(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars).trimEnd()}\n\n[Truncated: showing the first ${maxChars} of ${text.length} characters.]`;
}

export function formatFetchedPage(title: string, finalUrl: string, text: string, maxChars: number): string {
  const head = `${title ? `# ${title}\n` : ""}URL: ${finalUrl}\n\n`;
  return head + truncateWithNote(text || "(No readable text found.)", maxChars);
}

export interface SearchResult { title: string; url: string; snippet: string }

function results(raw: unknown, pick: (entry: Record<string, unknown>) => unknown[]): SearchResult[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 100).flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const [title, url, snippet] = pick(entry as Record<string, unknown>);
    if (typeof url !== "string" || url.length > 2048 || !/^https?:\/\/\S+$/i.test(url)) return [];
    return [{
      title: typeof title === "string" ? stripTags(title).slice(0, 300) : "",
      url,
      snippet: typeof snippet === "string" ? stripTags(snippet).slice(0, 600) : "",
    }];
  });
}

/** SearXNG JSON format: { results: [{ title, url, content }] }. */
export function parseSearxngResults(body: unknown): SearchResult[] {
  return results((body as { results?: unknown } | null)?.results, (entry) => [entry.title, entry.url, entry.content]);
}

/** Brave Search API: { web: { results: [{ title, url, description }] } }; descriptions carry <strong> markup. */
export function parseBraveResults(body: unknown): SearchResult[] {
  return results((body as { web?: { results?: unknown } } | null)?.web?.results, (entry) => [entry.title, entry.url, entry.description]);
}

/**
 * Numbered markdown list; each result's URL is on its own line. The query goes last, so the first
 * URL in the output is always the top result and a following Fetch page block opens it.
 */
export function formatSearchResults(query: string, found: SearchResult[], count: number): string {
  const shown = found.slice(0, count);
  if (!shown.length) return `No search results.\n\nQuery: ${query}`;
  return [...shown.map((result, index) =>
    [`${index + 1}. **${result.title || result.url}**`, `   ${result.url}`, ...(result.snippet ? [`   ${result.snippet}`] : [])].join("\n")),
  `Query: ${query}`].join("\n\n");
}
