"use client";

import { useRef, useState } from "react";
import type { Dispatch, FocusEvent, SetStateAction } from "react";
import { PIPELINE_FILE_MAX_CHARS } from "./pipeline-file";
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

type Panel = "import" | "share" | "agents" | null;

/** Closes a menu when focus leaves it (click elsewhere or Tab away). */
function closeOnBlur(close: () => void) {
  return (event: FocusEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) close();
  };
}

/**
 * Pipelines sidebar section: one row of controls (+ New and a menu for importing), the searchable list, and a menu on
 * the open pipeline's row for what you do to it (duplicate, share, publish). Panels open below the list.
 */
export function PipelineLibrary({ state, activeId, busy, generatingPipeline, ready, pipelineSearch, setPipelineSearch, starredOnly, setStarredOnly, onSelect, onToggleStar, onCreate, sharing }: PipelineLibraryProps) {
  const pipelineImportRef = useRef<HTMLInputElement>(null);
  const [menu, setMenu] = useState<"library" | "row" | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [agentLibrary, setAgentLibrary] = useState<Awaited<ReturnType<typeof sharing.listLibrary>> | null>(null);
  const [agentLibraryError, setAgentLibraryError] = useState("");
  const locked = busy || generatingPipeline || !ready;
  const full = state.pipelines.length >= 100;

  function open(next: Panel) {
    setMenu(null);
    setPanel(next);
    sharing.setPasteOpen(next === "import");
    if (next !== "import") sharing.setPasteText("");
  }

  async function openAgents() {
    open("agents");
    setAgentLibrary(null);
    setAgentLibraryError("");
    try { setAgentLibrary(await sharing.listLibrary()); }
    catch (e) { setAgentLibraryError(e instanceof Error ? e.message : "The agents library could not be read."); }
  }

  const pipelineQuery = pipelineSearch.trim().toLowerCase();
  const listedPipelines = state.pipelines
    .filter((pipeline) => (!starredOnly || pipeline.starred) && (!pipelineQuery || pipelineSearchText(pipeline, state.customBlocks).includes(pipelineQuery)))
    .sort((a, b) => Number(!!b.starred) - Number(!!a.starred));

  return <div className={s.pipelineLibrary}>
      <div className={s.libraryHeader}>
        <span className={s.libraryTitle}>Pipelines <span>{state.pipelines.length}</span></span>
        <button type="button" className={s.libraryNew} aria-label="New pipeline" disabled={locked || full} onClick={() => onCreate(false)}>+ New</button>
        <div className={s.menuWrap} onBlur={closeOnBlur(() => setMenu((m) => m === "library" ? null : m))}>
          <button type="button" className={s.menuButton} aria-label="More pipeline actions" aria-haspopup="menu" aria-expanded={menu === "library"} onClick={() => setMenu((m) => m === "library" ? null : "library")}>&#8943;</button>
          {menu === "library" && <div className={s.menu} role="menu">
            <button type="button" role="menuitem" disabled={locked || full} onClick={() => open("import")}>Import…</button>
            <button type="button" role="menuitem" disabled={locked || full} onClick={() => void openAgents()}>Open from agents</button>
          </div>}
        </div>
      </div>
      <div className={s.pipelineSearch}>
        <input aria-label="Search pipelines" placeholder="Search pipelines" value={pipelineSearch} onChange={(e) => setPipelineSearch(e.target.value)} />
        <button type="button" aria-pressed={starredOnly} aria-label="Show starred pipelines only" title="Show starred pipelines only" onClick={() => setStarredOnly((on) => !on)}>{starredOnly ? "★" : "☆"}</button>
      </div>
      <div className={s.savedPipelineList}>{listedPipelines.map((pipeline) => <div key={pipeline.id} className={s.savedPipelineRow}>
        <button className={`${s.savedPipeline} ${pipeline.id === activeId ? s.savedPipelineActive : ""}`} disabled={busy || generatingPipeline} onClick={() => onSelect(pipeline)}>
          <strong>{pipeline.name || "Untitled pipeline"}{!isPipelineSaved(pipeline) && " (unsaved)"}</strong><small>{pipeline.description || `${pipeline.graph.nodes.length} blocks`}</small>
        </button>
        <button type="button" className={`${s.starButton} ${pipeline.starred ? s.starred : ""}`} aria-pressed={!!pipeline.starred} aria-label={`${pipeline.starred ? "Unstar" : "Star"} ${pipeline.name || "Untitled pipeline"}`} onClick={() => onToggleStar(pipeline.id)}>{pipeline.starred ? "★" : "☆"}</button>
        {pipeline.id === state.activePipelineId && <div className={s.menuWrap} onBlur={closeOnBlur(() => setMenu((m) => m === "row" ? null : m))}>
          <button type="button" className={s.rowMenuButton} aria-label={`Actions for ${pipeline.name || "Untitled pipeline"}`} aria-haspopup="menu" aria-expanded={menu === "row"} disabled={locked} onClick={() => setMenu((m) => m === "row" ? null : "row")}>&#8943;</button>
          {menu === "row" && <div className={s.menu} role="menu">
            <button type="button" role="menuitem" disabled={locked || full} onClick={() => { setMenu(null); onCreate(true); }}>Duplicate</button>
            <button type="button" role="menuitem" onClick={() => open("share")}>Share…</button>
            <button type="button" role="menuitem" onClick={() => { setMenu(null); void sharing.publishToAgents(); }}>Publish to agents</button>
          </div>}
        </div>}
      </div>)}
      {listedPipelines.length === 0 && <p className={s.emptyNote}>{starredOnly && !pipelineQuery ? "No starred pipelines yet." : "No pipelines match this search."}</p>}</div>

      {panel === "share" && <div className={s.pastePanel} role="region" aria-label="Share pipeline">
        <div className={s.pipelineListActions}>
          <button disabled={locked} onClick={() => void sharing.copyShareCode()} title="One line of text that any Whittle can import. API keys are not included.">Copy share code</button>
          <button disabled={locked} onClick={() => void sharing.copyPipelineAsText()} title="Readable Markdown with an importable data block. API keys are not included.">Copy as text</button>
        </div>
        <div className={s.pipelineListActions}>
          <button disabled={locked} onClick={sharing.exportPipeline} title="Download a .whittle.json file. API keys are not included.">Download file</button>
          <button onClick={() => open(null)}>Close</button>
        </div>
      </div>}

      {panel === "import" && <div className={s.pastePanel} role="region" aria-label="Import pipeline">
        <textarea aria-label="Shared pipeline text" placeholder="Paste a share code, shared text or JSON" value={sharing.pasteText} maxLength={PIPELINE_FILE_MAX_CHARS} onChange={(e) => sharing.setPasteText(e.target.value)} rows={4} />
        <div className={s.pipelineListActions}>
          <button disabled={!sharing.pasteText.trim() || busy} onClick={() => { sharing.importPasted(); setPanel(null); }}>Import pasted pipeline</button>
          <button disabled={locked || full} onClick={() => pipelineImportRef.current?.click()} title="A .whittle.json, .md or .txt file">Choose file…</button>
        </div>
        <div className={s.pipelineListActions}><button onClick={() => open(null)}>Cancel</button></div>
      </div>}

      {panel === "agents" && <div className={s.pastePanel} role="region" aria-label="Agents library">
        {agentLibraryError && <p className={s.agentLibraryNote} role="alert">{agentLibraryError}</p>}
        {agentLibrary?.length === 0 && <p className={s.agentLibraryNote}>Nothing published yet.</p>}
        {agentLibrary?.map((item) => <button key={item.file} className={s.savedPipeline} disabled={busy} title={item.file} onClick={() => { open(null); void sharing.openFromLibrary(item.file); }}>
          <strong>{item.name || item.file}{!item.valid && " (needs fixes)"}</strong><small>{item.description || item.file}</small>
        </button>)}
        <div className={s.pipelineListActions}><button onClick={() => open(null)}>Close</button></div>
      </div>}

      <input ref={pipelineImportRef} type="file" accept=".json,.md,.markdown,.txt,application/json,text/markdown,text/plain" hidden aria-label="Import pipeline file" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; setPanel(null); void sharing.importPipeline(file); }} />
    </div>;
}
