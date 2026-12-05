"use client";

import { useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { createPipelineFile, createPipelineMarkdown, importPipelineFile, pipelineFileName, pipelineMarkdownName, PIPELINE_FILE_MAX_CHARS } from "./pipeline-file";
import { autoLayout, blocksOverlap } from "./auto-layout";
import { encryptPipeline, findShareCode, packPipeline, unlockPipeline } from "./pipeline-pack";
import { withTabs, workspaceSecrets } from "./studio-helpers";
import { isPipelineSaved } from "./studio-state";
import type { SavedPipeline, StudioState } from "./studio-state";
import { sendsData } from "./workspace-backup";

type SharingOptions = {
  state: StudioState;
  setState: Dispatch<SetStateAction<StudioState>>;
  busy: boolean;
  activePipeline?: SavedPipeline;
  setError: (error: string) => void;
  setStatus: (status: string) => void;
  /** Saves or drops pending edits before another pipeline opens. */
  clearUndo: () => void;
  /** Resets the editor after an imported pipeline opened (selection, run marks, sidebar, Pipelines tab). */
  onOpened: () => void;
};

/** Pipeline sharing: export/import files, copy as text, share codes, paste, and publishing for agents. */
export function usePipelineSharing({ state, setState, busy, activePipeline, setError, setStatus, clearUndo, onOpened }: SharingOptions) {
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pastePassword, setPastePassword] = useState("");
  const [shareOpen, setShareOpen] = useState(false);
  const [sharePassword, setSharePassword] = useState("");
  const [pasteText, setPasteText] = useState("");

  function pipelineFileText(): string {
    const secrets = workspaceSecrets(state);
    return createPipelineFile({ name: state.pipelineName, input: state.input, graph: state.graph, description: activePipeline?.description, exampleInput: activePipeline?.exampleInput }, state.models, state.customBlocks, secrets);
  }

  /** Copies a readable Markdown version (steps, wiring, models, plus the importable data block) to share as text. */
  async function copyPipelineAsText() {
    if (!activePipeline) return;
    let markdown: string;
    try { markdown = createPipelineMarkdown(pipelineFileText()); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to share this pipeline."); return; }
    try {
      await navigator.clipboard.writeText(markdown);
      setError("");
      setStatus(`Copied "${state.pipelineName.trim() || "Untitled pipeline"}" as text. Paste it anywhere; whoever receives it can use Paste pipeline in Whittle. API keys are not included.`);
    } catch {
      // Clipboard can be blocked (permissions, insecure origin): fall back to a .md download.
      const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url; link.download = pipelineMarkdownName(state.pipelineName); link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      setStatus("Clipboard unavailable, so the shareable text was downloaded as a .md file instead.");
    }
  }

  /**
   * Publishes the pipeline to the server's library, the folder agents reach through the MCP endpoint.
   * It is a snapshot: publish again after editing. Asks before replacing a published pipeline of the same name.
   */
  async function publishToAgents() {
    if (!activePipeline || busy) return;
    // Published pipelines run with the server's keys (agents and schedules). An unsaved import with HTTP or Fetch page
    // blocks has not been reviewed yet, so ask first.
    if (!isPipelineSaved(activePipeline) && sendsData({ graph: state.graph }, state.customBlocks)
      && !window.confirm("This pipeline is unsaved and has HTTP API or Fetch page blocks. Once published, agents and schedules can run it with the server's keys. Review its blocks first. Publish anyway?")) return;
    let content: string;
    try { content = pipelineFileText(); }
    catch (e) { setError(e instanceof Error ? e.message : "Unable to publish this pipeline."); return; }
    const name = state.pipelineName.trim() || "Untitled pipeline";
    const send = async (overwrite: boolean) => {
      const response = await fetch("/api/pipeline", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "library-save", content, ...(overwrite ? { overwrite: true } : {}) }) });
      const data = await response.json().catch(() => ({})) as { error?: string; file?: string };
      return { ok: response.ok, data };
    };
    try {
      let result = await send(false);
      if (!result.ok && /already exists/.test(result.data.error ?? "")) {
        if (!window.confirm(`A pipeline named "${name}" is already published for agents. Replace it with this version?`)) return;
        result = await send(true);
      }
      if (!result.ok) { setError(result.data.error ?? "Publishing failed."); return; }
      setError("");
      setStatus(`Published "${name}" for agents (${result.data.file}). Agents connected to this server's MCP can now find and run it. Publish again after editing; API keys are not included.${activePipeline.description ? "" : " Tip: add a description (Inspector, with no block selected) so agents know when to use it."}`);
    } catch {
      setError("The server could not be reached.");
    }
  }

  /** Copies a compact share code; with a password it is encrypted (AES-GCM) so only people with the password can open it. */
  async function copyShareCode() {
    if (!activePipeline) return;
    try {
      const fileText = pipelineFileText();
      const code = sharePassword ? await encryptPipeline(fileText, sharePassword) : packPipeline(fileText);
      try { await navigator.clipboard.writeText(code); }
      catch { setError("The clipboard is unavailable in this browser. Use Copy as text or Export pipeline instead."); return; }
      setShareOpen(false); setSharePassword(""); setError("");
      setStatus(sharePassword
        ? `Copied an encrypted share code for "${state.pipelineName.trim() || "Untitled pipeline"}". Send the password separately. API keys are not included.`
        : `Copied a share code for "${state.pipelineName.trim() || "Untitled pipeline"}" (${code.length} characters). API keys are not included.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to create a share code.");
    }
  }

  async function importPasted() {
    const code = findShareCode(pasteText);
    if (code?.encrypted) {
      if (!pastePassword) { setError("This share code is password-protected. Enter its password."); return; }
      try { importPipelineText(await unlockPipeline(pasteText, pastePassword)); setPastePassword(""); }
      catch (e) { setError(e instanceof Error ? e.message : "Unable to open this share code."); }
      return;
    }
    importPipelineText(pasteText);
  }

  function importPipelineText(text: string) {
    if (busy) return;
    try {
      const result = importPipelineFile(text, state);
      // Pipelines written by agents or by hand can stack blocks on top of each other; spread those out.
      const tidied = blocksOverlap(result.pipeline.graph);
      if (tidied) result.pipeline = { ...result.pipeline, graph: autoLayout(result.pipeline.graph) };
      clearUndo();
      setState((prev) => ({ ...prev, models: result.models, customBlocks: result.customBlocks, pipelines: [...prev.pipelines, result.pipeline],
        activePipelineId: result.pipeline.id, graph: result.pipeline.graph, pipelineName: result.pipeline.name, input: result.pipeline.input,
        openPipelineIds: withTabs(prev.openPipelineIds, [prev.activePipelineId, result.pipeline.id]) }));
      onOpened(); setError("");
      setPasteOpen(false); setPasteText("");
      const added = [
        result.addedModels.length ? `Added ${result.addedModels.length} model${result.addedModels.length === 1 ? "" : "s"} without API keys (${result.addedModels.join(", ")}); add keys before running.` : "",
        result.addedBlocks.length ? `Added ${result.addedBlocks.length} custom block${result.addedBlocks.length === 1 ? "" : "s"}.` : "",
        tidied ? "Its blocks overlapped, so they were arranged automatically." : "",
      ].filter(Boolean).join(" ");
      setStatus(`Imported "${result.pipeline.name}". Review it and click Save before running it in Chat.${added ? ` ${added}` : ""}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to import this pipeline.");
    }
  }

  function exportPipeline() {
    if (!activePipeline) return;
    try {
      const text = pipelineFileText();
      const url = URL.createObjectURL(new Blob([text], { type: "application/json;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = pipelineFileName(state.pipelineName);
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      setError("");
      setStatus(`Exported "${state.pipelineName.trim() || "Untitled pipeline"}". API keys are not included.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to export this pipeline.");
    }
  }

  /** Pipelines in the agents library (~/.whittle/pipelines, or the server's library), including ones agents built. */
  async function listLibrary(): Promise<Array<{ file: string; name?: string; description?: string; valid: boolean }>> {
    const response = await fetch("/api/pipeline", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "library-list" }) });
    const data = await response.json().catch(() => ({})) as { error?: string; pipelines?: Array<{ file: string; name?: string; description?: string; valid: boolean }> };
    if (!response.ok) throw new Error(data.error ?? "The agents library could not be read.");
    return data.pipelines ?? [];
  }

  /** Opens a library pipeline as an unsaved draft, as an import would. */
  async function openFromLibrary(name: string) {
    if (busy) return;
    try {
      const response = await fetch("/api/pipeline", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "library-get", name }) });
      const data = await response.json().catch(() => ({})) as { error?: string; content?: string };
      if (!response.ok || typeof data.content !== "string") { setError(data.error ?? "That pipeline could not be opened."); return; }
      importPipelineText(data.content);
    } catch {
      setError("The server could not be reached.");
    }
  }

  async function importPipeline(file: File | undefined) {
    if (!file || busy) return;
    if (file.size > PIPELINE_FILE_MAX_CHARS * 4) { setError("Pipeline file is larger than 2 MiB."); return; }
    importPipelineText(await file.text());
  }

  return {
    pasteOpen, setPasteOpen, pastePassword, setPastePassword, shareOpen, setShareOpen, sharePassword, setSharePassword, pasteText, setPasteText,
    copyPipelineAsText, publishToAgents, copyShareCode, importPasted, exportPipeline, importPipeline, listLibrary, openFromLibrary,
  };
}
