"use client";

import type { PipelineNode } from "@/lib/pipeline";
import { BLOCKS } from "./studio-helpers";
import s from "./studio.module.css";

type BlockPaletteProps = {
  busy: boolean;
  generatingPipeline: boolean;
  onAdd: (type: PipelineNode["type"]) => void;
};

/** Pipelines sidebar palette of built-in blocks: click to add, drag to place. */
export function BlockPalette({ busy, generatingPipeline, onAdd }: BlockPaletteProps) {
  return <>
    <p className={s.sidebarHint}>Click to add. Drag onto the canvas to place.</p>
    <div className={s.blockList}>{BLOCKS.map((block) => <button key={block.type} className={s.paletteItem} disabled={busy || generatingPipeline} draggable={!busy && !generatingPipeline}
      onDragStart={(e) => e.dataTransfer.setData("application/x-pipeline-node", JSON.stringify({ type: block.type }))} onClick={() => onAdd(block.type)}>
      <span className={`${s.blockMark} ${s[block.type]}`}>{block.mark}</span><span><strong>{block.label}</strong><small>{block.detail}</small></span><span className={s.plus}>+</span>
    </button>)}</div>
  </>;
}
