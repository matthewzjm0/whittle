/** Extracts a playable single-file HTML document from model output: a full document, or the largest fenced ```html block. */
export function extractHtmlDocument(text: string): string | null {
  return splitHtmlResponse(text)?.html ?? null;
}

/** Keep the rest of the response visible while presenting the detected document as a file. */
export function splitHtmlResponse(text: string): { html: string; before: string; after: string } | null {
  let best: { html: string; start: number; end: number } | undefined;
  for (const match of text.matchAll(/```[ \t]*(?:x?html5?|htm)?[ \t]*\r?\n([\s\S]*?)```/gi)) {
    const body = match[1];
    if (/<!doctype html\b|<html[\s>]|<body[\s>]|<script[\s>]|<canvas[\s>]/i.test(body) && (!best || body.length > best.html.length)) {
      best = { html: body, start: match.index, end: match.index + match[0].length };
    }
  }
  if (best) return { html: ensureDocument(best.html.trim()), before: text.slice(0, best.start).trim(), after: text.slice(best.end).trim() };
  // A bare `<html>` mention (inline code, prose) must not read as a document; require a closing tag.
  if (!/<\/html\s*>/i.test(text)) return null;
  const starts = [/<!doctype html\b/gi, /<html[\s>]/gi]
    .flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match.index))
    .filter((index): index is number => index !== undefined);
  if (!starts.length) return null;
  const start = Math.min(...starts);
  const close = text.slice(start).match(/<\/html\s*>/i);
  const end = close && close.index !== undefined ? start + close.index + close[0].length : text.length;
  return { html: text.slice(start, end).trim(), before: text.slice(0, start).trim(), after: text.slice(end).trim() };
}

function ensureDocument(fragment: string): string {
  if (/<!doctype html\b|<html[\s>]/i.test(fragment)) return fragment;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Whittle output</title></head><body>${fragment}</body></html>`;
}

/** A standalone preview cannot provide relative stylesheet or script files. This is a warning, not a validator. */
export function hasLocalAssetReferences(html: string): boolean {
  const source = html.replace(/<!--[\s\S]*?-->/g, "");
  for (const match of source.matchAll(/<(script|link)\b[^>]*>/gi)) {
    const tag = match[0];
    const attribute = match[1].toLowerCase() === "script" ? "src" : "href";
    if (attribute === "href" && !/\brel\s*=\s*(?:["'][^"']*\bstylesheet\b[^"']*["']|stylesheet\b)/i.test(tag)) continue;
    const value = tag.match(new RegExp(`\\s${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
    const url = (value?.[1] ?? value?.[2] ?? value?.[3] ?? "").trim();
    if (url && !/^(?:https?:|data:|blob:|\/\/|#)/i.test(url)) return true;
  }
  return false;
}
