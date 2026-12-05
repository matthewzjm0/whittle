"use client";

import { useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { PIPELINE_FILE_MAX_CHARS } from "./pipeline-file";
import { findShareCode } from "./pipeline-pack";
import { pipelineSearchText } from "./studio-helpers";
import { isPipelineSaved } from "./studio-state";
import type { SavedPipeline, StudioState } from "./studio-state";
import type { usePipelineSharing } from "./usePipelineSharing";
import s from "./studio.module.css";

type PipelineLibraryProps = {
  state: StudioState;
  /** The highlighted pipeline: the one a running chat executes, otherwise the active one. */
  activeId: string;
  busy: boolean;
  generatingPipeline: boolean;
  ready: boolean;
  pipelineSearch: string;
  setPipelineSearch: (search: string) => void;
  starredOnly: boolean;
  setStarredOnly: Dispatch<SetStateAction<boolean>>;
  onSelect: (pipeline: SavedPipeline) => void;
  onToggleStar: (id: string) => void;
  onCreate: (duplicate: boolean) => void;
  sharing: ReturnType<typeof usePipelineSharing>;
};

/** Pipelines sidebar section: search, stars, the pipeline list, and create/share/import actions. */
export function PipelineLibrary({ state, activeId, busy, generatingPipeline, ready, pipelineSearch, setPipelineSearch, starredOnly, setStarredOnly, onSelect, onToggleStar, onCreate, sharing }: PipelineLibraryProps) {
  const pipelineImportRef = useRef<HTMLInputElement>(null);
  const [agentLibrary, setAgentLibrary] = useState<Awaited<ReturnType<typeof sharing.listLibrary>> | null>(null);
  const [agentLibraryError, setAgentLibraryError] = useState("");
  async function toggleAgentLibrary() {
    if (agentLibrary) { setAgentLibrary(null); return; }
    setAgentLibraryError("");
    try { setAgentLibrary(await sharing.listLibrary()); }
    catch (e) { setAgentLibraryError(e instanceof Error ? e.message : "The agents library could not be read."); }
  }
  const pipelineQuery = pipelineSearch.trim().toLowerCase();
  const listedPipelines = state.pipelines
    .filter((pipeline) => (!starredOnly || pipeline.starred) && (!pipelineQuery || pipelineSearchText(pipeline, state.customBlocks).includes(pipelineQuery)))
    .sort((a, b) => Number(!!b.starred) - Number(!!a.starred));
  return <div className={s.pipelineLibrary}>
      <div className={s.sectionTitle}>Pipelines <span>{state.pipelines.length}</span></div>
      <div className={s.pipelineSearch}>
        <input aria-label="Search pipelines" placeholder="Search names, blocks, prompts..." value={pipelineSearch} onChange={(e) => setPipelineSearch(e.target.value)} />
        <button type="button" aria-pressed={starredOnly} aria-label="Show starred pipelines only" title="Show starred pipelines only" onClick={() => setStarredOnly((on) => !on)}>{starredOnly ? "\u2605" : "\u2606"}</button>
      </div>
      <div className={s.savedPipelineList}>{listedPipelines.map((pipeline) => <div key={pipeline.id} className={s.savedPipelineRow}>
        <button className={`${s.savedPipeline} ${pipeline.id === activeId ? s.savedPipelineActive : ""}`} disabled={busy || generatingPipeline} onClick={() => onSelect(pipeline)}>
          <strong>{pipeline.name || "Untitled pipeline"}{!isPipelineSaved(pipeline) && " (unsaved)"}</strong><small>{pipeline.description || `${pipeline.graph.nodes.filter((node) => node.type === "model").length} model · ${pipeline.graph.nodes.filter((node) => node.type === "custom").length} custom · ${pipeline.graph.nodes.length} blocks`}</small>
        </button>
        <button type="button" className={`${s.starButton} ${pipeline.starred ? s.starred : ""}`} aria-pressed={!!pipeline.starred} aria-label={`${pipeline.starred ? "Unstar" : "Star"} ${pipeline.name || "Untitled pipeline"}`} onClick={() => onToggleStar(pipeline.id)}>{pipeline.starred ? "\u2605" : "\u2606"}</button>
      </div>)}
      {listedPipelines.length === 0 && <p className={s.emptyNote}>{starredOnly && !pipelineQuery ? "No starred pipelines yet. Click a star to keep a pipeline at the top." : "No pipelines match this search."}</p>}</div>
      <div className={s.pipelineListActions}><button disabled={busy || generatingPipeline || !ready || state.pipelines.length >= 100} onClick={() => onCreate(false)}>+ New pipeline</button><button disabled={busy || generatingPipeline || !ready || state.pipelines.length >= 100} onClick={() => onCreate(true)}>Duplicate active</button></div>
      <div className={s.pipelineListActions}><button disabled={busy || generatingPipeline || !ready} onClick={sharing.exportPipeline} title="Download this pipeline as a .whittle.json file. API keys are not included.">Export pipeline</button><button disabled={busy || generatingPipeline || !ready} onClick={() => void sharing.copyPipelineAsText()} title="Copy a readable Markdown version to paste into a chat, email or note. API keys are not included.">Copy as text</button><button disabled={busy || generatingPipeline || !ready} aria-expanded={sharing.shareOpen} onClick={() => sharing.setShareOpen((open) => !open)} title="Copy a compact share code, optionally password-encrypted">Share code</button></div>
      <div className={s.pipelineListActions}><button disabled={busy || generatingPipeline || !ready} onClick={() => void sharing.publishToAgents()} title="Save this pipeline into the server's library so agents (Claude Code, OpenCode, others) can find and run it through MCP">Publish to agents</button><button disabled={busy || generatingPipeline || !ready || state.pipelines.length >= 100} aria-expanded={!!agentLibrary} onClick={() => void toggleAgentLibrary()} title="Open a pipeline from the agents library, including ones Claude Code or OpenCode built">Open from agents</button></div>
      {agentLibraryError && <p className={s.agentLibraryNote} role="alert">{agentLibraryError}</p>}
      {agentLibrary && <div className={s.pastePanel}>
        {agentLibrary.length === 0 && <p className={s.agentLibraryNote}>No pipelines in the agents library yet. Publish one, or ask an agent to build one.</p>}
        {agentLibrary.map((item) => <button key={item.file} className={s.savedPipeline} disabled={busy} title={item.file} onClick={() => { setAgentLibrary(null); void sharing.openFromLibrary(item.file); }}>
          <strong>{item.name || item.file}{!item.valid && " (needs fixes)"}</strong><small>{item.description || item.file}</small>
        </button>)}
        <div className={s.pipelineListActions}><button onClick={() => setAgentLibrary(null)}>Close</button></div>
      </div>}
      {sharing.shareOpen && <div className={s.pastePanel}>
        <input type="password" aria-label="Share code password" placeholder="Optional password (6+ characters) to encrypt" value={sharing.sharePassword} onChange={(e) => sharing.setSharePassword(e.target.value)} autoComplete="new-password" />
        <div className={s.pipelineListActions}><button disabled={busy || (sharing.sharePassword.length > 0 && sharing.sharePassword.length < 6)} onClick={() => void sharing.copyShareCode()}>{sharing.sharePassword ? "Copy encrypted code" : "Copy share code"}</button><button onClick={() => { sharing.setShareOpen(false); sharing.setSharePassword(""); }}>Cancel</button></div>
      </div>}
      <div className={s.pipelineListActions}><button disabled={busy || generatingPipeline || !ready || state.pipelines.length >= 100} onClick={() => pipelineImportRef.current?.click()} title="Add a pipeline from a .whittle.json, .md or .txt file">Import pipeline</button><button disabled={busy || generatingPipeline || !ready || state.pipelines.length >= 100} aria-expanded={sharing.pasteOpen} onClick={() => sharing.setPasteOpen((open) => !open)} title="Paste a shared pipeline (text or JSON)">Paste pipeline</button></div>
      {sharing.pasteOpen && <div className={s.pastePanel}>
        <textarea aria-label="Shared pipeline text" placeholder="Paste a shared Whittle pipeline: the whole message, a share code, or its JSON" value={sharing.pasteText} maxLength={PIPELINE_FILE_MAX_CHARS} onChange={(e) => sharing.setPasteText(e.target.value)} rows={5} />
        {findShareCode(sharing.pasteText)?.encrypted && <input type="password" aria-label="Pasted share code password" placeholder="Password for this share code" value={sharing.pastePassword} onChange={(e) => sharing.setPastePassword(e.target.value)} autoComplete="off" />}
        <div className={s.pipelineListActions}><button disabled={!sharing.pasteText.trim() || busy} onClick={() => void sharing.importPasted()}>Import pasted pipeline</button><button onClick={() => { sharing.setPasteOpen(false); sharing.setPasteText(""); sharing.setPastePassword(""); }}>Cancel</button></div>
      </div>}
      <input ref={pipelineImportRef} type="file" accept=".json,.md,.markdown,.txt,application/json,text/markdown,text/plain" hidden aria-label="Import pipeline file" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; void sharing.importPipeline(file); }} />
    </div>;
}
