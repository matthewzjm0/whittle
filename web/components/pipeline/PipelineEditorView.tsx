"use client";

import { defaultGraph } from "@/lib/pipeline";
import type { PipelineGraph, PipelineNode } from "@/lib/pipeline";
import { PipelineCanvas } from "./PipelineCanvas";
import type { PipelineNodeStatus } from "./PipelineCanvas";
import type { RunStats } from "./run-stats";
import { isPipelineSaved } from "./studio-state";
import type { SavedPipeline, StudioState } from "./studio-state";
import s from "./studio.module.css";

type PipelineEditorViewProps = {
  state: StudioState;
  openTabs: SavedPipeline[];
  activePipeline?: SavedPipeline;
  /** The pipeline a running chat is executing; the editor then shows it read-only as a live monitor. */
  monitorPipeline?: SavedPipeline;
  busy: boolean;
  generatingPipeline: boolean;
  ready: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onSelectPipeline: (pipeline: SavedPipeline) => void;
  onCloseTab: (id: string) => void;
  onRename: (name: string) => void;
  onEditDetails: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onDelete: () => void;
  onSave: () => void;
  changeGraph: (graph: PipelineGraph) => void;
  onDeselect: () => void;
  canvasGraph: PipelineGraph;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  activeNodeId?: string;
  nodeStatuses: Record<string, PipelineNodeStatus>;
  outputs: Record<string, string>;
  runStats?: RunStats;
  onAddModel: () => void;
  onAddNode: (type: PipelineNode["type"], modelId?: string, preset?: { label: string; prompt: string }, customBlockId?: string) => void;
};

/** The Pipelines tab: open-pipeline tabs, the editor toolbar and the canvas. */
export function PipelineEditorView({ state, openTabs, activePipeline, monitorPipeline, busy, generatingPipeline, ready, canUndo, canRedo, onSelectPipeline, onCloseTab, onRename, onEditDetails, onUndo, onRedo, onDelete, onSave, changeGraph, onDeselect,
  canvasGraph, selectedId, onSelect, activeNodeId, nodeStatuses, outputs, runStats, onAddModel, onAddNode }: PipelineEditorViewProps) {
  return <>
    {!monitorPipeline && <div className={s.pipelineTabs} role="tablist" aria-label="Open pipelines">
      {openTabs.map((pipeline) => <div key={pipeline.id} className={`${s.pipelineTab} ${pipeline.id === state.activePipelineId ? s.pipelineTabActive : ""}`}>
        <button role="tab" aria-selected={pipeline.id === state.activePipelineId} disabled={busy || generatingPipeline} onClick={() => onSelectPipeline(pipeline)} title={pipeline.description ? `${pipeline.name || "Untitled pipeline"}: ${pipeline.description}` : pipeline.name || "Untitled pipeline"}>
          {pipeline.starred && <span className={s.tabStar} aria-hidden="true">{"\u2605"}</span>}
          <span className={s.tabName}>{pipeline.name || "Untitled pipeline"}</span>
          {!isPipelineSaved(pipeline) && <span className={s.tabDirty} aria-label="unsaved">{"\u25cf"}</span>}
        </button>
        {openTabs.length > 1 && <button className={s.tabClose} disabled={busy || generatingPipeline} aria-label={`Close ${pipeline.name || "Untitled pipeline"} tab`} onClick={() => onCloseTab(pipeline.id)}>&times;</button>}
      </div>)}
    </div>}
    <div className={s.pageToolbar}>
      {monitorPipeline
        ? <div><span className={s.eyebrow}>LIVE CHAT PIPELINE MONITOR</span><h1>{monitorPipeline.name}</h1></div>
        : <div><span className={s.eyebrow}>{isPipelineSaved(activePipeline) ? "SAVED" : "UNSAVED"} WORKFLOW &middot; {state.pipelines.length} TOTAL</span><input aria-label="Pipeline name" className={s.pipelineName} value={state.pipelineName} maxLength={100} disabled={busy} onChange={(e) => onRename(e.target.value)} />
          <button type="button" className={s.pipelineDescription} onClick={onEditDetails} title="Edit the description and example input">{activePipeline?.description || "Add a description so agents know when to use this pipeline"}</button></div>}
      <div className={s.toolbarActions}>
        <button className={s.ghostButton} disabled={busy || generatingPipeline || !canUndo} onClick={onUndo} title="Undo the last pipeline change (Ctrl+Z)">Undo</button>
        <button className={s.ghostButton} disabled={busy || generatingPipeline || !canRedo} onClick={onRedo} title="Redo the change you undid (Ctrl+Shift+Z or Ctrl+Y)">Redo</button>
        <button className={s.ghostButton} disabled={busy || generatingPipeline || !ready} title="Replace this pipeline's blocks with an empty Start-to-Output graph" onClick={() => { if (window.confirm("Reset this pipeline to an empty Start-to-Output graph? Models and conversations will be kept.")) { changeGraph(defaultGraph()); onDeselect(); } }}>Reset</button>
        <button className={s.deletePipelineButton} disabled={busy || generatingPipeline || !ready || state.pipelines.length <= 1} onClick={onDelete} title="Delete this pipeline">Delete pipeline</button>
        <button className={isPipelineSaved(activePipeline) ? s.ghostButton : s.primaryButton} disabled={busy || generatingPipeline || !ready} onClick={onSave} title="Save so this pipeline can run in Chat">Save</button>
      </div>
    </div>
    <PipelineCanvas graph={canvasGraph} models={state.models} customBlocks={state.customBlocks} selectedId={selectedId} onSelect={onSelect} onChange={changeGraph} activeNodeId={activeNodeId} nodeStatuses={nodeStatuses} outputs={outputs} runStats={runStats} disabled={busy || generatingPipeline || !ready} onAddModel={onAddModel} onAddNode={onAddNode} />
  </>;
}
