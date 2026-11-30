/** Splits chat text into plain runs and explicit, bounded math formulas. */
export type Piece = { raw: string; formula?: string; display?: boolean };
const MAX_FORMULAS = 100;
const MAX_FORMULA_LENGTH = 4096;

/**
 * Precomputes, in one pass, whether each character is escaped (preceded by an odd run of backslashes) and the longest
 * backtick run that starts at or after each position. Both used to be recomputed per character, which made long runs
 * of backslashes or backticks (for example in a fetched page) freeze the tab.
 */
function scan(text: string) {
  const odd = new Uint8Array(text.length + 1); // odd[i]: the backslash run ending just before i has odd length
  for (let i = 0; i < text.length; i++) odd[i + 1] = text[i] === "\\" ? 1 - odd[i] : 0;
  let longestFrom: Int32Array | undefined;
  return {
    escaped: (index: number) => odd[index] === 1,
    /** Whether a run of `length` backticks occurs at or after `from` (inside a longer run counts, as with indexOf). */
    backticksAfter: (from: number, length: number) => {
      if (!longestFrom) {
        longestFrom = new Int32Array(text.length + 1);
        let run = 0;
        for (let i = text.length - 1; i >= 0; i--) {
          run = text[i] === "`" ? run + 1 : 0;
          longestFrom[i] = Math.max(longestFrom[i + 1], run);
        }
      }
      return from <= text.length && longestFrom[from] >= length;
    },
  };
}

/** Preserve text and code verbatim; only explicit, bounded math delimiters are rendered. */
export function splitMathText(text: string): Piece[] {
  const parts: Piece[] = [];
  let plainStart = 0;
  let index = 0;
  let formulas = 0;
  const { escaped: isEscaped, backticksAfter } = scan(text);
  const escaped = (_text: string, at: number) => isEscaped(at);
  while (index < text.length && formulas < MAX_FORMULAS) {
    if (text[index] === "`" && !escaped(text, index)) {
      let end = index;
      while (text[end] === "`") end++;
      const closing = backticksAfter(end, end - index) ? text.indexOf(text.slice(index, end), end) : -1;
      // An unmatched run of backticks is literal text; keep scanning after it.
      if (closing < 0) { index = end; continue; }
      index = closing + end - index;
      continue;
    }
    let open = ""; let close = ""; let display = false;
    if (!escaped(text, index) && text.startsWith("\\(", index)) { open = "\\("; close = "\\)"; }
    else if (!escaped(text, index) && text.startsWith("\\[", index)) { open = "\\["; close = "\\]"; display = true; }
    else if (text[index] === "$" && !escaped(text, index)) {
      if (text[index + 1] === "$") { open = "$$"; close = "$$"; display = true; }
      else if (text[index + 1] && !/\s/.test(text[index + 1])) { open = "$"; close = "$"; }
    }
    if (!open) { index++; continue; }
    const windowEnd = Math.min(text.length, index + open.length + MAX_FORMULA_LENGTH + close.length);
    const window = text.slice(index + open.length, windowEnd);
    let relativeEnd = window.indexOf(close);
    while (relativeEnd >= 0 && escaped(text, index + open.length + relativeEnd)) relativeEnd = window.indexOf(close, relativeEnd + close.length);
    const end = relativeEnd < 0 ? -1 : index + open.length + relativeEnd;
    if (end < 0 || end - index - open.length > MAX_FORMULA_LENGTH || end === index + open.length
      || (!display && text.slice(index + open.length, end).includes("\n"))
      || (open === "$" && (/\s/.test(text[end - 1]) || /[0-9]/.test(text[end + 1] ?? "")))) {
      index += open.length;
      continue;
    }
    if (index > plainStart) parts.push({ raw: text.slice(plainStart, index) });
    parts.push({ raw: text.slice(index, end + close.length), formula: text.slice(index + open.length, end), display });
    formulas++;
    index = end + close.length;
    plainStart = index;
  }
  if (plainStart < text.length) parts.push({ raw: text.slice(plainStart) });
  return parts;
}
