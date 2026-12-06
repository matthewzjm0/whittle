"use client";

import { LIMITS } from "@/lib/pipeline";
import type { StudioModel } from "@/lib/pipeline";
import s from "./studio.module.css";

type ModelLibraryProps = {
  models: StudioModel[];
  busy: boolean;
  generatingPipeline: boolean;
  ready: boolean;
  /** On the Pipelines tab a model is added (or dragged) as a block; elsewhere it is used for the conversation. */
  pipelineTab: boolean;
  onUse: (model: StudioModel) => void;
  onEdit: (id: string) => void;
  onAdd: () => void;
  /** Only Settings adds models; elsewhere an empty list points there. */
  canAdd: boolean;
  onOpenSettings: () => void;
};

/** Sidebar section listing the workspace's models. */
export function ModelLibrary({ models, busy, generatingPipeline, ready, pipelineTab, onUse, onEdit, onAdd, canAdd, onOpenSettings }: ModelLibraryProps) {
  return <div className={s.modelLibrary}>
      <div className={s.sectionTitle}>Your models <span>{models.length}</span></div>
      {models.map((model) => <div key={model.id} className={s.modelRow}>
        <button disabled={busy || generatingPipeline} draggable={pipelineTab && !busy && !generatingPipeline} onDragStart={(e) => e.dataTransfer.setData("application/x-pipeline-node", JSON.stringify({ type: "model", modelId: model.id }))}
          onClick={() => onUse(model)} title={pipelineTab ? `Add ${model.name} block` : `Use ${model.name} directly`}>
          <span className={`${s.blockMark} ${s.model}`}>AI</span><span><strong>{model.name}</strong><small>{model.model}</small></span>
        </button><button className={s.modelSettings} disabled={busy || generatingPipeline} aria-label={`Edit ${model.name}`} onClick={() => onEdit(model.id)}>...</button>
      </div>)}
      {models.length === 0 && !canAdd && <button type="button" className={s.linkButton} onClick={onOpenSettings}>Add a model in Settings &rarr;</button>}
      {canAdd && <button className={s.addModel} disabled={busy || generatingPipeline || !ready || models.length >= LIMITS.models} onClick={onAdd}>+ Add model</button>}
    </div>;
}
