"use client";

import type { CustomBlockDefinition } from "@/lib/pipeline";
import { customBlockKind } from "./studio-helpers";
import s from "./studio.module.css";

type CustomBlockLibraryProps = {
  customBlocks: CustomBlockDefinition[];
  busy: boolean;
  generatingPipeline: boolean;
  ready: boolean;
  onAdd: (block: CustomBlockDefinition) => void;
  onEdit: (id: string) => void;
  onCreate: () => void;
};

/** Pipelines sidebar section with the reusable custom block definitions. */
export function CustomBlockLibrary({ customBlocks, busy, generatingPipeline, ready, onAdd, onEdit, onCreate }: CustomBlockLibraryProps) {
  return <details className={s.customBlockLibrary} open={customBlocks.length > 0}>
      <summary className={s.sectionTitle}>Custom blocks <span>{customBlocks.length}</span></summary>
      {customBlocks.map((block) => <div className={s.customBlockRow} key={block.id}>
        <button className={s.customBlockAdd} title={`Add ${block.name} block`} disabled={busy || generatingPipeline} draggable={!busy && !generatingPipeline} onDragStart={(e) => e.dataTransfer.setData("application/x-pipeline-node", JSON.stringify({ type: "custom", customBlockId: block.id, label: block.name }))} onClick={() => onAdd(block)}>
          <span className={`${s.blockMark} ${s.customMark}`} aria-hidden="true">{block.action.kind === "model" ? "AI" : block.action.kind === "template" ? "TXT" : block.action.kind === "math" ? "123" : block.action.kind === "check" ? "CHK" : block.action.kind === "http" ? "API" : block.action.kind === "fetch" ? "GET" : block.action.kind === "search" ? "WEB" : "$"}</span><span><strong>{block.name}</strong><small>{customBlockKind(block)}</small></span>
        </button>
        <button className={s.modelSettings} disabled={busy || generatingPipeline} aria-label={`Edit custom block ${block.name}`} onClick={() => onEdit(block.id)}>Edit</button>
      </div>)}
      <button className={s.addModel} disabled={busy || generatingPipeline || !ready || customBlocks.length >= 64} onClick={onCreate}>+ Create custom block</button>
    </details>;
}
