import { memo } from "react";
import katex from "katex";
import { splitMathText } from "./math-split";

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
