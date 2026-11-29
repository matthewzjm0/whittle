import { memo } from "react";
import katex from "katex";

type Piece = { raw: string; formula?: string; display?: boolean };
const MAX_FORMULAS = 100;
const MAX_FORMULA_LENGTH = 4096;

function escaped(text: string, index: number): boolean {
  let count = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) count++;
  return count % 2 === 1;
}

/** Preserve text and code verbatim; only explicit, bounded math delimiters are rendered. */
export function splitMathText(text: string): Piece[] {
  const parts: Piece[] = [];
  let plainStart = 0;
  let index = 0;
  let formulas = 0;
  while (index < text.length && formulas < MAX_FORMULAS) {
    if (text[index] === "`" && !escaped(text, index)) {
      let end = index;
      while (text[end] === "`") end++;
      const closing = text.indexOf(text.slice(index, end), end);
      if (closing < 0) break;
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

export const MathText = memo(function MathText({ text }: { text: string }) {
  return <>{splitMathText(text).map((piece, index) => {
    if (piece.formula === undefined) return <span key={index}>{piece.raw}</span>;
    try {
      const html = katex.renderToString(piece.formula, { displayMode: piece.display, throwOnError: true, trust: false, maxExpand: 500, maxSize: 10, strict: "ignore" });
      return <span key={index} dangerouslySetInnerHTML={{ __html: html }} />;
    } catch {
      return <span key={index}>{piece.raw}</span>;
    }
  })}</>;
});
