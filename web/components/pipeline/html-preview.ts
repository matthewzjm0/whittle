/** Extracts a playable single-file HTML document from model output: a full document, or the largest fenced ```html block. */
export function extractHtmlDocument(text: string): string | null {
  const direct = directDocument(text);
  if (direct) return direct;
  const fenced = fencedDocument(text);
  return fenced ? ensureDocument(fenced.trim()) : null;
}

function directDocument(text: string): string | null {
  // A bare `<html>` mention (inline code, prose) must not read as a document; require a closing tag.
  if (!/<\/html\s*>/i.test(text)) return null;
  const starts = [/<!doctype html\b/gi, /<html[\s>]/gi]
    .flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match.index))
    .filter((index): index is number => index !== undefined);
  if (!starts.length) return null;
  const start = Math.min(...starts);
  const close = text.slice(start).match(/<\/html\s*>/i);
  return text.slice(start, close && close.index !== undefined ? start + close.index + close[0].length : text.length).trim();
}

function fencedDocument(text: string): string | null {
  let best: string | null = null;
  for (const match of text.matchAll(/```[ \t]*[a-z0-9_-]*[ \t]*\r?\n([\s\S]*?)```/gi)) {
    const body = match[1];
    if (/<!doctype html\b|<html[\s>]|<body[\s>]|<script[\s>]|<canvas[\s>]/i.test(body) && (best === null || body.length > best.length)) best = body;
  }
  return best;
}

function ensureDocument(fragment: string): string {
  if (/<!doctype html\b|<html[\s>]/i.test(fragment)) return fragment;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Whittle output</title></head><body>${fragment}</body></html>`;
}
