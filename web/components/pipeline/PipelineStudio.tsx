"use client";

import Link from "next/link";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { defaultGraph, DEFAULT_DELEGATED_WORKERS, estimateRunCost, estimateTokens, LIMITS, reachableNodes, validateGraph } from "@/lib/pipeline";
import type { CustomBlockDefinition, PipelineGraph, PipelineNode, StudioModel, TokenUsage } from "@/lib/pipeline";
import { ModelDialog } from "./ModelDialog";
import { CustomBlockDialog } from "./CustomBlockDialog";
import type { PipelineNodeStatus } from "./PipelineCanvas";
import { useRunStats } from "./useRunStats";
import { RunSummary } from "./RunSummary";
import { BlueprintGallery } from "./BlueprintGallery";
import { findLooseBlocks, looseBlocksWarning } from "./loose-blocks";
import { AutoPipelineGenerator } from "./AutoPipelineGenerator";
import { extractFileText } from "./file-input";
import { SHOW_PIPELINE_TEMPLATES } from "./feature-flags";
import { RunsView } from "./RunsView";
import { PipelineInspector } from "./PipelineInspector";
import { PipelineLibrary } from "./PipelineLibrary";
import { BlockPalette } from "./BlockPalette";
import { CustomBlockLibrary } from "./CustomBlockLibrary";
import { ModelLibrary } from "./ModelLibrary";
import { ConversationList } from "./ConversationList";
import { usePipelineSharing } from "./usePipelineSharing";
import { PipelineEditorView } from "./PipelineEditorView";
import { ChatView } from "./ChatView";
import { ChatContextInspector } from "./ChatContextInspector";
import { SettingsView } from "./SettingsView";
import type { GeneratedPipeline } from "./pipeline-generator";
import {
  applyResponseModeToCustomBlocks, applyResponseModeToGraph,
  resolveOutputTokens,
} from "./response-settings";
import { chatContext, formatPipelineChatInput, isPipelineSaved, newChatMessage, newConversation } from "./studio-state";
import { useStudioPersistence } from "./useStudioPersistence";
import { useBackgroundRuns } from "./useBackgroundRuns";
import { fitChatContext } from "./fit-chat-context";
import { notifyRunFinished } from "./background-run";
import { chatFitOptions, chatPipelineGraph } from "./run-request";
import type { ChatMessage, Conversation, SavedPipeline, StudioState } from "./studio-state";
import { applyWorkspaceBackup } from "./workspace-backup";
import { BLOCKS, saveActivePipeline, withTabs } from "./studio-helpers";
import type { ChatAttachment, WorkerInput } from "./studio-helpers";
import s from "./studio.module.css";

export function PipelineStudio() {
  const runMetrics = useRunStats();
  const [tab, setTab] = useState<"pipeline" | "chat" | "runs" | "settings">("chat");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [modelEditor, setModelEditor] = useState<string | null>(null);
  const [customBlockEditor, setCustomBlockEditor] = useState<string | null>(null);
  const [status, setStatus] = useState("Ready. Add a model or build a pipeline from custom actions.");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<"chat" | null>(null);
  const [generatingPipeline, setGeneratingPipeline] = useState(false);
  const [activeNodeId, setActiveNodeId] = useState<string>();
  const [nodeStatuses, setNodeStatuses] = useState<Record<string, PipelineNodeStatus>>({});
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  // Live worker requests stay in page memory only; the last ten per worker are retained for retry loops.
  const [workerInputs, setWorkerInputs] = useState<Record<string, WorkerInput[]>>({});
  const [workerInputPipelineId, setWorkerInputPipelineId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [extractingFile, setExtractingFile] = useState(false);
  // Attachments stay in memory per conversation: extracted text is spliced into the
  // outgoing message only, so the composer shows a compact file chip instead of the full text.
  const [attachments, setAttachments] = useState<Record<string, ChatAttachment[]>>({});
  const [search, setSearch] = useState("");
  const [showContext, setShowContext] = useState(false);
  const [showMath, setShowMath] = useState(false);
  const [artifactPanelOpen, setArtifactPanelOpen] = useState(false);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const requestRef = useRef<AbortController | null>(null);
  /** The background run this page is following, so Stop can stop it on the server. */
  const backgroundRunRef = useRef<string | null>(null);
  const userStoppedRef = useRef(false);
  const endRef = useRef<HTMLDivElement>(null);
  const attachmentRef = useRef<HTMLInputElement>(null);
  const [pipelineSearch, setPipelineSearch] = useState("");
  const [starredOnly, setStarredOnly] = useState(false);
  /** Set by user edits to the active pipeline; autosave only saves what the user changed, never fresh imports. */
  const userEditRef = useRef(false);
  const { state, setState, ready, stateRef, storageLocked, unreadableStorage, unlockStorage, changedElsewhere } = useStudioPersistence({ setStatus, busy: !!busy, userEditRef });
  const draftRef = useRef<HTMLTextAreaElement>(null);
  const attachmentConversationRef = useRef<string | null>(null);
  const undoRef = useRef<PipelineGraph[]>([]);
  const redoRef = useRef<PipelineGraph[]>([]);
  const undoCoalesceRef = useRef(false);
  const lastEditAtRef = useRef(0);

  useEffect(() => {
    // Chat is the default view; ?tab=pipeline|chat|settings pins a specific one for links and tests.
    const requested = new URLSearchParams(window.location.search).get("tab");
    // The URL is only readable after hydration.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (requested === "pipeline" || requested === "chat" || requested === "runs" || requested === "settings") setTab(requested);
    return () => requestRef.current?.abort();
  }, []);

  const conversation = state.conversations.find((c) => c.id === state.activeConversationId);
  useEffect(() => { attachmentConversationRef.current = conversation?.id ?? null; }, [conversation?.id]);
  const activePipeline = state.pipelines.find((pipeline) => pipeline.id === state.activePipelineId) ?? state.pipelines[0];
  const openTabs = withTabs(state.openPipelineIds, [state.activePipelineId])
    .map((id) => state.pipelines.find((pipeline) => pipeline.id === id)).filter((pipeline): pipeline is SavedPipeline => !!pipeline);
  const chatPipeline = state.pipelines.find((pipeline) => pipeline.id === conversation?.pipelineId);
  const chatUsesPipeline = !!conversation?.pipelineId;
  const chatPipelineUnsaved = chatUsesPipeline && !!chatPipeline && !isPipelineSaved(chatPipeline);
  const currentAttachments = conversation ? attachments[conversation.id] ?? [] : [];
  const pendingContent = [
    draft.trim(),
    ...currentAttachments.map((file) => `--- File: ${file.name} ---\n${file.text}`),
  ].filter(Boolean).join("\n\n");
  const savedPipelines = state.pipelines.filter(isPipelineSaved);
  const chatModel = state.models.find((m) => m.id === conversation?.modelId);
  const monitorChatPipeline = busy === "chat" && chatUsesPipeline ? chatPipeline : undefined;
  const canvasGraph = monitorChatPipeline?.graph ?? state.graph;
  const canvasRun = runMetrics.run?.pipelineId === (monitorChatPipeline?.id ?? state.activePipelineId) ? runMetrics.run : undefined;
  const selectedNode = canvasGraph.nodes.find((n) => n.id === selectedId);
  const selectedCustomBlock = selectedNode?.type === "custom" ? state.customBlocks.find((block) => block.id === selectedNode.customBlockId) : undefined;
  const context = conversation ? chatContext(conversation) : [];
  // Shared with background-run resume (run-request.ts), so a resumed run rebuilds the same request.
  const fitOptions = chatFitOptions(state, conversation);
  const chatPipelineModels = fitOptions.pipelineModels;
  const nextFit = conversation ? fitChatContext(conversation, [...conversation.messages, ...(draft.trim() || currentAttachments.length ? [{ id: "draft", role: "user" as const, content: pendingContent, createdAt: 0 }] : [])], fitOptions) : undefined;
  const nextContext = nextFit?.messages ?? [];
  const pipelineInput = formatPipelineChatInput(nextContext);
  const chatContextTokens = chatUsesPipeline
    ? Math.max(0, ...chatPipelineModels.map(({ prompt }) => estimateTokens([
      ...(conversation?.system.trim() || prompt ? [{ role: "system" as const, content: [conversation?.system.trim(), prompt].filter(Boolean).join("\n\n") }] : []),
      { role: "user", content: pipelineInput },
    ])))
    : estimateTokens(nextContext);
  const chatWindow = chatUsesPipeline ? (chatPipelineModels.length ? Math.min(...chatPipelineModels.map(({ model }) => model.contextWindow)) : undefined) : chatModel?.contextWindow;
  const contextTokens = chatContextTokens;
  const chatOutputTokens = resolveOutputTokens(state.outputTokensMode, state.maxOutputTokens, state.responseMode, contextTokens, chatWindow, chatUsesPipeline);
  const contextRatio = chatWindow ? Math.min(100, (contextTokens + chatOutputTokens) / chatWindow * 100) : 0;
  const chatEstimate = chatUsesPipeline && chatPipeline
    ? estimateRunCost(
      applyResponseModeToGraph(chatPipeline.graph, state.responseMode),
      applyResponseModeToCustomBlocks(state.customBlocks, state.responseMode),
      state.models,
      pipelineInput,
      chatOutputTokens,
    )
    : undefined;
  const graphErrors = validateGraph(canvasGraph, state.models, state.customBlocks);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "end" }); }, [conversation?.id, conversation?.messages.length, busy]);

  const sharing = usePipelineSharing({ state, setState, busy: !!busy, activePipeline, setError, setStatus, clearUndo,
    onOpened: () => { setSelectedId(null); setNodeStatuses({}); setOutputs({}); setSidebarOpen(false); setTab("pipeline"); } });

  // "Open in Whittle" links from agents: /builder?open=<library file> opens that pipeline once the workspace has loaded.
  const openFromLink = useEffectEvent(() => {
    const params = new URLSearchParams(window.location.search);
    const name = params.get("open");
    if (!name) return;
    params.delete("open");
    window.history.replaceState(null, "", `${window.location.pathname}${params.size ? `?${params}` : ""}${window.location.hash}`);
    void sharing.openFromLibrary(name);
  });
  useEffect(() => { if (ready) openFromLink(); }, [ready]);

  function pushUndo(previous: PipelineGraph, coalesce: boolean) {
    // Small edits (typing, dragging) merge into one undo step only while they keep coming: after a second's pause the
    // next edit starts a new step, so one Ctrl+Z never wipes a long editing session.
    const now = performance.now();
    const burst = now - lastEditAtRef.current < 1000;
    lastEditAtRef.current = now;
    // A new edit ends the redo history, as in any editor.
    redoRef.current = [];
    setCanRedo(false);
    if (coalesce && undoCoalesceRef.current && burst) return;
    undoRef.current = [...undoRef.current.slice(-49), previous];
    undoCoalesceRef.current = coalesce;
    setCanUndo(true);
  }

  function resetHistory() {
    undoRef.current = [];
    redoRef.current = [];
    undoCoalesceRef.current = false;
    setCanUndo(false);
    setCanRedo(false);
  }

  function clearUndo() {
    // Switching away saves pending edits now, instead of dropping the autosave that was about to happen.
    if (userEditRef.current && state.autosavePipelines) setState(saveActivePipeline);
    userEditRef.current = false;
    resetHistory();
  }

  /** Replaces the whole workspace from a backup and resets the editor session, so nothing from before leaks in. */
  function restoreWorkspace(restored: StudioState) {
    if (busy) return;
    resetHistory();
    userEditRef.current = false;
    unlockStorage();
    runMetrics.clear();
    setState((previous) => applyWorkspaceBackup(previous, restored));
    setSelectedId(null); setNodeStatuses({}); setOutputs({}); setError("");
    setStatus("Replaced the workspace with the backup.");
  }

  function downloadUnreadableStorage() {
    const raw = unreadableStorage();
    if (raw === null) return;
    const url = URL.createObjectURL(new Blob([raw], { type: "application/json;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url; link.download = "whittle-unreadable-workspace.json"; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  function changeGraph(graph: PipelineGraph) {
    if (requestRef.current) return;
    const previous = state.graph;
    if (graph !== previous) pushUndo(previous, previous.nodes.length === graph.nodes.length && previous.edges.length === graph.edges.length);
    runMetrics.clear();
    userEditRef.current = true;
    setState((prev) => ({ ...prev, graph, pipelines: prev.pipelines.map((pipeline) => pipeline.id === prev.activePipelineId ? { ...pipeline, graph, saved: false } : pipeline) }));
    setNodeStatuses({});
    setOutputs({});
  }

  /** Shows a graph from the undo or redo history; the graph it replaces goes onto the other stack. */
  function showHistoryGraph(graph: PipelineGraph, message: string) {
    undoCoalesceRef.current = false;
    userEditRef.current = true;
    setCanUndo(undoRef.current.length > 0);
    setCanRedo(redoRef.current.length > 0);
    setState((prev) => ({ ...prev, graph, pipelines: prev.pipelines.map((pipeline) => pipeline.id === prev.activePipelineId ? { ...pipeline, graph, saved: false } : pipeline) }));
    setSelectedId(null); setNodeStatuses({}); setOutputs({}); setError("");
    setStatus(message);
  }

  function undoGraph() {
    if (requestRef.current || generatingPipeline) return;
    const previous = undoRef.current.pop();
    if (!previous) return;
    redoRef.current = [...redoRef.current.slice(-49), state.graph];
    showHistoryGraph(previous, "Undid the last pipeline change.");
  }

  function redoGraph() {
    if (requestRef.current || generatingPipeline) return;
    const next = redoRef.current.pop();
    if (!next) return;
    undoRef.current = [...undoRef.current.slice(-49), state.graph];
    showHistoryGraph(next, "Redid the pipeline change.");
  }

  const handleUndoKey = useEffectEvent((event: KeyboardEvent) => {
    if (!(event.ctrlKey || event.metaKey)) return;
    const key = event.key.toLowerCase();
    const redo = (key === "z" && event.shiftKey) || (key === "y" && !event.shiftKey);
    const undo = key === "z" && !event.shiftKey;
    if (!undo && !redo) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox']")) return;
    if (requestRef.current || generatingPipeline || (undo ? !canUndo : !canRedo)) return;
    event.preventDefault();
    if (undo) undoGraph(); else redoGraph();
  });

  useEffect(() => {
    window.addEventListener("keydown", handleUndoKey);
    return () => window.removeEventListener("keydown", handleUndoKey);
  }, []);

  function addNode(type: PipelineNode["type"], modelId?: string, preset?: { label: string; prompt: string }, customBlockId?: string) {
    if (busy) return;
    if (state.graph.nodes.length >= LIMITS.nodes) { setError("A pipeline can contain at most 64 blocks."); return; }
    const model = state.models.find((m) => m.id === modelId);
    const coordinator = type === "delegated" ? model ?? state.models[0] : undefined;
    const agentModel = type === "agent" ? model ?? state.models[0] : undefined;
    const customBlock = state.customBlocks.find((block) => block.id === customBlockId);
    if (type === "model" && !model) { setModelEditor("new"); return; }
    if (type === "agent" && !agentModel) { setModelEditor("new"); return; }
    if (type === "custom" && !customBlock) { setError("Choose an available custom block from the library."); return; }
    const node: PipelineNode = {
      id: crypto.randomUUID(), type, label: preset?.label ?? (type === "delegated" ? "Delegated block" : undefined) ?? model?.name ?? customBlock?.name ?? BLOCKS.find((b) => b.type === type)?.label ?? "Model",
      x: 360 + (state.graph.nodes.length % 3) * 24, y: 120 + Math.floor(state.graph.nodes.length / 3) * 150,
      ...(type === "model" ? { modelId, prompt: preset?.prompt ?? "" } : {}),
      ...(type === "agent" ? { modelId: agentModel?.id, prompt: "" } : {}),
      ...(type === "delegated" ? {
        ...(coordinator ? { modelId: coordinator.id } : {}),
        workerModelIds: state.models.map((item) => item.id),
        maxWorkers: DEFAULT_DELEGATED_WORKERS,
      } : {}),
      ...(type === "custom" ? { customBlockId: customBlock!.id } : {}),
      ...(type === "condition" ? { condition: "contains", value: "" } : {}),
      ...(type === "check" ? { checkOperator: "contains" as const, value: "" } : {}),
      ...(type === "variable" ? { variable: "result", value: "{{value}}" } : {}),
    };
    changeGraph({ ...state.graph, nodes: [...state.graph.nodes, node] });
    setSelectedId(node.id);
    setInspectorOpen(true);
    setSidebarOpen(false);
    setStatus("Block added. Connect its ports to include it in the pipeline.");
  }

  function updateConversation(patch: Partial<Conversation>, id = conversation?.id) {
    setState((prev) => ({ ...prev, conversations: prev.conversations.map((c) => c.id === id ? { ...c, ...patch } : c) }));
  }

  function updatePipelineName(name: string) {
    userEditRef.current = true;
    setState((prev) => ({ ...prev, pipelineName: name, pipelines: prev.pipelines.map((pipeline) => pipeline.id === prev.activePipelineId ? { ...pipeline, name, saved: false } : pipeline) }));
  }

  function selectPipeline(pipeline: SavedPipeline) {
    if (busy || pipeline.id === state.activePipelineId) return;
    clearUndo();
    setState((prev) => ({ ...prev, activePipelineId: pipeline.id, graph: pipeline.graph, pipelineName: pipeline.name, input: pipeline.input,
      openPipelineIds: withTabs(prev.openPipelineIds, [prev.activePipelineId, pipeline.id]) }));
    setSelectedId(null); setNodeStatuses({}); setOutputs({}); setError(""); setSidebarOpen(false);
    setStatus(`Opened pipeline "${pipeline.name}".`);
  }

  /** Closes a pipeline tab (the pipeline itself is kept). Closing the active tab opens its neighbour. */
  function closeTab(id: string) {
    if (busy) return;
    const tabs = openTabs.map((tab) => tab.id);
    if (tabs.length <= 1) return;
    const index = tabs.indexOf(id);
    const remaining = tabs.filter((tabId) => tabId !== id);
    if (id !== state.activePipelineId) {
      setState((prev) => ({ ...prev, openPipelineIds: remaining }));
      return;
    }
    const next = state.pipelines.find((pipeline) => pipeline.id === remaining[Math.max(0, index - 1)]);
    if (!next) return;
    clearUndo();
    setState((prev) => ({ ...prev, activePipelineId: next.id, graph: next.graph, pipelineName: next.name, input: next.input, openPipelineIds: remaining }));
    setSelectedId(null); setNodeStatuses({}); setOutputs({}); setError("");
  }

  /** Description and example input are metadata: they never change how a pipeline runs, so editing them keeps its saved state. */
  function updatePipelineDetails(patch: { description?: string; exampleInput?: string }) {
    setState((prev) => ({ ...prev, pipelines: prev.pipelines.map((pipeline) => {
      if (pipeline.id !== prev.activePipelineId) return pipeline;
      const next: SavedPipeline = { ...pipeline, ...patch };
      if (!next.description?.trim()) delete next.description;
      if (!next.exampleInput?.trim()) delete next.exampleInput;
      return next;
    }) }));
  }

  function toggleStar(id: string) {
    setState((prev) => ({ ...prev, pipelines: prev.pipelines.map((pipeline) => pipeline.id === id ? { ...pipeline, starred: !pipeline.starred } : pipeline) }));
  }

  function createPipeline(duplicate = false) {
    if (busy || !ready) return;
    if (state.pipelines.length >= 100) { setError("You can save up to 100 pipelines."); return; }
    const source = duplicate ? activePipeline : undefined;
    const id = crypto.randomUUID();
    let graph = defaultGraph();
    if (source) {
      const ids = new Map(source.graph.nodes.map((node) => [node.id, crypto.randomUUID()]));
      graph = {
        nodes: source.graph.nodes.map((node) => ({ ...node, id: ids.get(node.id)! })),
        edges: source.graph.edges.map((edge) => ({ ...edge, id: crypto.randomUUID(), from: ids.get(edge.from)!, to: ids.get(edge.to)! })),
      };
    }
    const name = source ? `${source.name} copy` : `Pipeline ${state.pipelines.length + 1}`;
    // New and duplicated pipelines are the user's own work, so autosave keeps them saved; imports are reviewed first,
    // and so is a copy of one that has not been reviewed yet.
    const pipeline = { id, name: name.slice(0, 100), graph, input: source?.input ?? "", saved: state.autosavePipelines && (!source || isPipelineSaved(source)) };
    clearUndo();
    setState((prev) => ({ ...prev, pipelines: [...prev.pipelines, pipeline], activePipelineId: id, graph, pipelineName: pipeline.name, input: pipeline.input,
      openPipelineIds: withTabs(prev.openPipelineIds, [prev.activePipelineId, id]) }));
    setSelectedId(null); setNodeStatuses({}); setOutputs({}); setError(""); setSidebarOpen(false); setTab("pipeline");
    setStatus(source ? `Created a copy of "${source.name}".` : "Created a new pipeline.");
  }

  function addGeneratedPipeline(pipeline: GeneratedPipeline): boolean {
    if (busy || state.pipelines.length >= 100) { setError("You can save up to 100 pipelines."); return false; }
    const errors = validateGraph(pipeline.graph, state.models, state.customBlocks);
    if (errors.length) { setError(`Generated pipeline is not valid: ${errors.join(" ")}`); return false; }
    clearUndo();
    setState((previous) => ({ ...previous, pipelines: [...previous.pipelines, { ...pipeline, saved: false }], activePipelineId: pipeline.id, graph: pipeline.graph, pipelineName: pipeline.name, input: pipeline.input,
      openPipelineIds: withTabs(previous.openPipelineIds, [previous.activePipelineId, pipeline.id]) }));
    setSelectedId(null); setNodeStatuses({}); setOutputs({}); setError(""); setSidebarOpen(false); setTab("pipeline");
    setStatus(`Generated "${pipeline.name}". Review its steps before running it.`);
    return true;
  }

  function savePipeline() {
    if (!activePipeline) return;
    const name = state.pipelineName.trim() || "Untitled pipeline";
    const saved = { ...activePipeline, name, graph: state.graph, input: state.input, saved: true };
    setState((prev) => ({ ...prev, pipelineName: name, pipelines: prev.pipelines.map((pipeline) => pipeline.id === saved.id ? saved : pipeline) }));
    setStatus(`Saved "${name}". Changes are also autosaved locally.`);
  }

  function deletePipeline() {
    if (!activePipeline || state.pipelines.length <= 1 || busy) return;
    if (!window.confirm(`Delete "${activePipeline.name}"? Conversations using it will be switched to direct model mode.`)) return;
    const remaining = state.pipelines.filter((pipeline) => pipeline.id !== activePipeline.id);
    const selected = remaining[0];
    clearUndo();
    setState((prev) => ({ ...prev, pipelines: remaining, activePipelineId: selected.id, graph: selected.graph, pipelineName: selected.name, input: selected.input,
      conversations: prev.conversations.map((item) => item.pipelineId === activePipeline.id ? { ...item, pipelineId: null } : item) }));
    setSelectedId(null); setNodeStatuses({}); setOutputs({}); setStatus(`Deleted "${activePipeline.name}".`);
  }

  function createConversation() {
    if (busy) return;
    if (state.conversations.length >= 100) { setError("Delete an older conversation before creating another (100 conversation limit)."); return; }
    const next = newConversation(state.models[0]?.id);
    setState((prev) => ({ ...prev, conversations: [next, ...prev.conversations], activeConversationId: next.id }));
    setDraft(""); setError(""); setSidebarOpen(false); setTab("chat");
  }

  /** Typing with no conversation selected starts one, so a first-time user can just type. */
  function startConversationWith(text: string) {
    if (busy || !ready) return;
    if (state.conversations.length >= 100) { setError("Delete an older conversation before creating another (100 conversation limit)."); return; }
    const next = newConversation(state.models[0]?.id);
    setState((prev) => ({ ...prev, conversations: [next, ...prev.conversations], activeConversationId: next.id }));
    setDraft(text); setError("");
  }

  const { settleRunningNodes, stop, streamPipelineEvents, runPipelineInBackground, deliverReply, resumeFromHistory } = useBackgroundRuns({
    state, stateRef, setState, ready, busy: !!busy, runMetrics, requestRef, backgroundRunRef, userStoppedRef, updateConversation,
    setBusy, setStatus, setError, setTab, setActiveNodeId, setNodeStatuses, setOutputs, setWorkerInputs, setWorkerInputPipelineId, setArtifactPanelOpen,
  });

  async function attachFile(file?: File) {
    if (!file || !conversation || extractingFile || busy) return;
    const conversationId = conversation.id;
    setExtractingFile(true);
    setError("");
    try {
      const extracted = (await extractFileText(file)).trim();
      if (attachmentConversationRef.current !== conversationId) return;
      if (!extracted) { setError("The selected file contains no extractable text."); return; }
      const fileLimit = Math.max(0, LIMITS.inputChars - file.name.length - 32);
      const text = extracted.length > fileLimit ? extracted.slice(0, fileLimit) : extracted;
      setStatus(extracted.length > fileLimit
        ? "File text was truncated to fit the message limit."
        : "File attached. Its text is included with your next message.");
      setAttachments((previous) => ({ ...previous, [conversationId]: [...previous[conversationId] ?? [], { name: file.name.replace(/[\r\n]/g, " "), text }] }));
    } catch (error) {
      if (attachmentConversationRef.current === conversationId) setError(error instanceof Error ? error.message : "Unable to extract text from this file.");
    } finally {
      setExtractingFile(false);
      if (attachmentRef.current) attachmentRef.current.value = "";
    }
  }

  function removeAttachment(index: number) {
    if (!conversation) return;
    const id = conversation.id;
    setAttachments((previous) => ({ ...previous, [id]: (previous[id] ?? []).filter((_, i) => i !== index) }));
  }

  function insertMath(before: string, after = "", fallback = "") {
    const textarea = draftRef.current;
    if (!textarea) return;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const selection = draft.slice(start, end) || fallback;
    const next = draft.slice(0, start) + before + selection + after + draft.slice(end);
    if (next.length > LIMITS.inputChars) { setError("This insertion would exceed the message size limit."); return; }
    setDraft(next);
    requestAnimationFrame(() => { textarea.focus(); textarea.setSelectionRange(start + before.length, start + before.length + selection.length); });
  }

  async function sendMessage(retry = false) {
    if (requestRef.current || generatingPipeline || extractingFile || !conversation) return;
    if (chatUsesPipeline ? !chatPipeline : !chatModel) {
      setError(chatUsesPipeline ? "This conversation's pipeline is missing. Select another pipeline or switch to a model." : "Add a model and select it for this conversation first.");
      return;
    }
    if (chatPipelineUnsaved) { setError("Save the selected pipeline in the Pipeline editor before sending or retrying."); return; }
    const text = draft.trim();
    if (!retry && !text && !currentAttachments.length) return;
    const content = [
      text,
      ...currentAttachments.map((file) => `--- File: ${file.name} ---\n${file.text}`),
    ].filter(Boolean).join("\n\n");
    if (!retry && content.length > (chatUsesPipeline ? LIMITS.inputChars : LIMITS.textChars)) {
      setError(chatUsesPipeline
        ? "Message with attachments exceeds the pipeline input limit. Shorten the message, remove a file, or reduce recent-message depth in Context settings."
        : "Message with attachments exceeds the per-message text limit. Shorten the message or remove a file.");
      setInspectorOpen(true);
      return;
    }
    const messages: ChatMessage[] = retry ? conversation.messages : [...conversation.messages, newChatMessage("user", content)];
    if (retry && messages.at(-1)?.role !== "user") return;
    const fitted = fitChatContext(conversation, messages, fitOptions);
    const requestMessages = fitted.messages;
    const serializedInput = formatPipelineChatInput(requestMessages);
    if (!fitted.fits) {
      setError("The latest message and instructions do not fit the available context or input limits. Shorten the message, remove an attachment, reduce reserved output, or choose a larger model window.");
      setInspectorOpen(true);
      return;
    }
    if (chatUsesPipeline && chatPipeline) {
      if (reachableNodes(chatPipeline.graph).some((node) => node.type === "delegated")) {
        setError("Legacy Team blocks cannot run. Convert them to Orchestrator mode and connect Worker blocks.");
        return;
      }
      if (serializedInput.length > LIMITS.inputChars) {
        setError("Pipeline chat input exceeds the size limit. Reduce the recent-message depth in Context settings.");
        setInspectorOpen(true);
        return;
      }
      const errors = validateGraph(chatPipeline.graph, state.models, state.customBlocks);
      if (errors.length) { selectPipeline(chatPipeline); setError(`The selected pipeline is not ready: ${errors.join(" ")}`); setTab("pipeline"); return; }
      const loose = findLooseBlocks(chatPipeline.graph);
      if (loose.length) {
        const warning = looseBlocksWarning(loose);
        selectPipeline(chatPipeline); setTab("pipeline"); setSelectedId(loose[0].id); setInspectorOpen(true);
        setError(warning); setStatus("Run cancelled. Remove or connect the loose blocks first."); window.alert(warning);
        return;
      }
      if (chatPipelineModels.some(({ prompt }) => [conversation.system.trim(), prompt].filter(Boolean).join("\n\n").length > LIMITS.templateChars)) {
        setError("Conversation instructions and a pipeline model step exceed the instruction size limit. Shorten one of them before sending.");
        setInspectorOpen(true);
        return;
      }
    } else if (chatModel && estimateTokens(requestMessages) + chatOutputTokens > chatModel.contextWindow) {
      setError("Context is full. Reduce recent messages or reserved output in Context settings, or choose a larger model window.");
      setInspectorOpen(true);
      return;
    }
    const id = conversation.id;
    if (!retry) {
      updateConversation({ messages, ...(conversation.messages.length === 0 ? { title: text.slice(0, 48) || currentAttachments[0]?.name || "New conversation" } : {}) }, id);
      setDraft("");
      // The attachment text is now embedded in the stored user message, so drop the chips.
      setAttachments((previous) => ({ ...previous, [id]: [] }));
    }
    setError(""); setBusy("chat"); setStatus(chatUsesPipeline ? `Running pipeline: ${chatPipeline?.name}...` : `Waiting for ${chatModel?.name}...`);
    if (chatUsesPipeline) { setActiveNodeId(undefined); setNodeStatuses({}); setOutputs({}); setWorkerInputs({}); setWorkerInputPipelineId(chatPipeline?.id ?? null); }
    if (chatUsesPipeline && chatPipeline) runMetrics.begin(chatPipeline, state.customBlocks);
    const controller = new AbortController(); requestRef.current = controller;
    userStoppedRef.current = false;
    let keepPending = false;
    try {
      let responseText = "";
      let responseUsage: TokenUsage | undefined;
      let responseName: string;
      if (chatUsesPipeline && chatPipeline) {
        const selectedPipeline = chatPipeline;
        const { graph, customBlocks } = chatPipelineGraph(state, conversation, selectedPipeline);
        const result = state.runSettings.background
          ? await runPipelineInBackground(graph, customBlocks, serializedInput, chatOutputTokens, controller, id, selectedPipeline)
          : await streamPipelineEvents(graph, customBlocks, serializedInput, chatOutputTokens, controller);
        responseText = result.text; responseUsage = result.usage; responseName = selectedPipeline.name;
        if (backgroundRunRef.current && state.runSettings.notifyBrowser) notifyRunFinished(`Whittle: "${selectedPipeline.name}" finished`, responseText);
      } else {
        const response = await fetch("/api/pipeline", {
          method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
          body: JSON.stringify({ mode: "chat", model: chatModel, messages: requestMessages, maxOutputTokens: chatOutputTokens, timeoutMs: state.providerTimeoutMs }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
        if (typeof data.text !== "string") throw new Error("The model returned no response.");
        responseText = data.text; responseUsage = data.usage; responseName = chatModel!.name;
      }
      deliverReply(id, messages, responseText, responseName, responseUsage, conversation.title.trim() || text.slice(0, 48));
    } catch (e) {
      // Leaving the page stops following a background run, not the run itself: keep it pending to reconnect later.
      if (controller.signal.aborted && backgroundRunRef.current && !userStoppedRef.current) keepPending = true;
      else if (controller.signal.aborted || userStoppedRef.current) { settleRunningNodes("stopped"); setStatus("Response stopped. You can retry the last message."); }
      else { settleRunningNodes("failed"); setError(e instanceof Error ? e.message : "Chat request failed."); setStatus("Chat request failed."); }
    } finally {
      if (backgroundRunRef.current && !keepPending) updateConversation({ pendingRun: undefined }, id);
      backgroundRunRef.current = null; userStoppedRef.current = false;
      requestRef.current = null; setBusy(null); setActiveNodeId(undefined);
      if (chatUsesPipeline && chatPipeline?.id !== state.activePipelineId) {
        setSelectedId(null); setNodeStatuses({}); setOutputs({});
      }
    }
  }

  function saveModel(model: StudioModel) {
    setState((prev) => ({ ...prev, models: prev.models.some((m) => m.id === model.id) ? prev.models.map((m) => m.id === model.id ? model : m) : [...prev.models, model] }));
    setModelEditor(null); setError(""); setStatus(`Model "${model.name}" is available in Pipeline and Chat. API key is saved in this browser.`);
  }

  function deleteModel(id: string) {
    if (state.pipelines.some((pipeline) => pipeline.graph.nodes.some((node) => node.modelId === id || node.workerModelIds?.includes(id)
      || node.leaderPool?.includes(id) || node.workerPool?.includes(id) || node.validatorModelId === id))
      || state.conversations.some((c) => c.modelId === id)
      || state.customBlocks.some((block) => block.action.kind === "model" && block.action.modelId === id)) {
      setError("This model is in use. Remove its pipeline or team assignments, change any custom model steps, and update conversations before deleting it."); return;
    }
    setState((prev) => ({ ...prev, models: prev.models.filter((m) => m.id !== id) })); setModelEditor(null);
  }

  function deleteArtifact(id: string) {
    setState((prev) => ({ ...prev, artifacts: prev.artifacts.filter((artifact) => artifact.id !== id) }));
  }

  function saveCustomBlock(block: CustomBlockDefinition) {
    setState((prev) => {
      const previous = prev.customBlocks.find((item) => item.id === block.id);
      const customBlocks = previous
        ? prev.customBlocks.map((item) => item.id === block.id ? block : item)
        : [...prev.customBlocks, block];
      const changed = previous && (previous.name !== block.name || JSON.stringify(previous.action) !== JSON.stringify(block.action));
      const pipelines = changed ? prev.pipelines.map((pipeline) => {
        if (!pipeline.graph.nodes.some((node) => node.type === "custom" && node.customBlockId === block.id)) return pipeline;
        const nodes = pipeline.graph.nodes.map((node) => node.type === "custom" && node.customBlockId === block.id && node.label === previous.name
          ? { ...node, label: block.name } : node);
        return { ...pipeline, saved: false, graph: { ...pipeline.graph, nodes } };
      }) : prev.pipelines;
      const active = pipelines.find((pipeline) => pipeline.id === prev.activePipelineId);
      return { ...prev, customBlocks, pipelines, ...(active ? { graph: active.graph } : {}) };
    });
    setCustomBlockEditor(null);
    setStatus(`Custom block "${block.name}" saved to your library.`);
  }

  function deleteCustomBlock(id: string) {
    if (state.pipelines.some((pipeline) => pipeline.graph.nodes.some((node) => node.type === "custom" && node.customBlockId === id))) {
      setError("This custom block is used by a saved pipeline. Remove its blocks from every pipeline before deleting the definition.");
      setCustomBlockEditor(null);
      return;
    }
    setState((prev) => ({ ...prev, customBlocks: prev.customBlocks.filter((block) => block.id !== id) }));
    setCustomBlockEditor(null);
  }

  function addCustomBlock(block: CustomBlockDefinition) {
    addNode("custom", undefined, undefined, block.id);
  }

  const selectedOutput = selectedId && Object.hasOwn(outputs, selectedId) ? outputs[selectedId] : undefined;
  const selectedWorkerInputs = selectedId && workerInputPipelineId === (monitorChatPipeline?.id ?? state.activePipelineId) ? workerInputs[selectedId] ?? [] : [];
  return (
    <div className={s.studio}>
      <header className={s.header}>
        <button className={s.mobileButton} onClick={() => setSidebarOpen(!sidebarOpen)} aria-label="Toggle library" aria-expanded={sidebarOpen}>&#9776;</button>
        <Link href="/builder" className={s.brand} title="Whittle"><span className={s.brandMark}>W</span><span>Whittle</span></Link>
        <nav className={s.tabs} aria-label="Studio views">
          <button className={tab === "chat" ? s.activeTab : ""} disabled={generatingPipeline} onClick={() => { setTab("chat"); setError(""); }}>Chat</button>
          <button className={tab === "pipeline" ? s.activeTab : ""} disabled={generatingPipeline} onClick={() => { setTab("pipeline"); setError(""); }}>Pipelines</button>
          <button className={tab === "runs" ? s.activeTab : ""} disabled={generatingPipeline} onClick={() => { setTab("runs"); setError(""); }}>Runs</button>
          <button className={tab === "settings" ? s.activeTab : ""} disabled={generatingPipeline} onClick={() => { setTab("settings"); setError(""); }}>Settings</button>
        </nav>
        <div className={s.headerActions}>
          <span className={s.localBadge}>LOCAL WORKSPACE</span>
          {(tab === "chat" || tab === "pipeline") && <button className={s.iconButton} onClick={() => setInspectorOpen(!inspectorOpen)} aria-expanded={inspectorOpen}>{tab === "chat" ? "Context" : "Inspector"}</button>}
          <button className={s.primaryButton} disabled={!!busy || generatingPipeline || !ready || state.models.length >= LIMITS.models} onClick={() => setModelEditor("new")}>+ Add model</button>
        </div>
      </header>

      <div className={s.body}>
        {sidebarOpen && <button className={s.scrim} aria-label="Close library" onClick={() => setSidebarOpen(false)} />}
        <aside className={`${s.sidebar} ${sidebarOpen ? s.sidebarOpen : ""}`} aria-label={tab === "pipeline" ? "Block library" : tab === "chat" ? "Conversations" : "Workspace settings"}>
          <div className={s.sidebarTitle}><span>{tab === "pipeline" ? "Block library" : tab === "chat" ? "Conversations" : "Global settings"}</span><span className={s.kicker}>{tab === "pipeline" ? "01" : tab === "chat" ? String(state.conversations.length).padStart(2, "0") : "02"}</span></div>
          {(tab === "settings" || tab === "runs") && <p className={s.sidebarHint}>{tab === "runs" ? "Run history is kept by the server, so it is shared by every browser that opens this Whittle server." : "Settings apply to runs in this workspace."}</p>}
          {tab === "pipeline" ? <>
            {SHOW_PIPELINE_TEMPLATES && <>
            <AutoPipelineGenerator models={state.models} disabled={!!busy || generatingPipeline || !ready || state.pipelines.length >= 100} onAddModel={() => setModelEditor("new")} onGeneratingChange={setGeneratingPipeline} onCreate={addGeneratedPipeline} />
            <BlueprintGallery models={state.models} disabled={!!busy || generatingPipeline || !ready || state.pipelines.length >= 100} onCreate={(pipeline) => {
              if (busy || state.pipelines.length >= 100) return;
              const unsaved = { ...pipeline, saved: false };
              setState((previous) => ({ ...previous, pipelines: [...previous.pipelines, unsaved] }));
              selectPipeline(unsaved);
            }} />
            </>}
            <PipelineLibrary state={state} activeId={monitorChatPipeline?.id ?? state.activePipelineId} busy={!!busy} generatingPipeline={generatingPipeline} ready={ready}
              pipelineSearch={pipelineSearch} setPipelineSearch={setPipelineSearch} starredOnly={starredOnly} setStarredOnly={setStarredOnly}
              onSelect={selectPipeline} onToggleStar={toggleStar} onCreate={createPipeline} sharing={sharing} />
            <BlockPalette busy={!!busy} generatingPipeline={generatingPipeline} onAdd={(type) => addNode(type)} />
            <CustomBlockLibrary customBlocks={state.customBlocks} busy={!!busy} generatingPipeline={generatingPipeline} ready={ready} onAdd={addCustomBlock} onEdit={setCustomBlockEditor} onCreate={() => setCustomBlockEditor("new")} />
          </> : tab === "settings" || tab === "runs" ? null : <>
            <ConversationList state={state} setState={setState} conversation={conversation} busy={!!busy} ready={ready} search={search} setSearch={setSearch} onCreate={createConversation}
              onOpen={(id) => { setState((p) => ({ ...p, activeConversationId: id })); setDraft(""); setError(""); setSidebarOpen(false); }} />
          </>}
          <ModelLibrary models={state.models} busy={!!busy} generatingPipeline={generatingPipeline} ready={ready} pipelineTab={tab === "pipeline"} onEdit={setModelEditor} onAdd={() => setModelEditor("new")}
            onUse={(model) => tab === "pipeline" ? addNode("model", model.id) : conversation ? updateConversation({ modelId: model.id, pipelineId: null }) : setModelEditor(model.id)} />
          <div className={s.storageActions}><span>{storageLocked ? "Not saving: saved workspace unreadable" : changedElsewhere ? "Not saving: changed in another tab" : "Autosaved locally"}</span></div>
        </aside>

        <main className={s.main}>
          {tab === "runs" ? <RunsView state={state} onResume={resumeFromHistory}
            onOpenConversation={(id) => { if (busy) return; setState((previous) => ({ ...previous, activeConversationId: id })); setTab("chat"); }} />
          : tab === "settings" ? <SettingsView state={state} setState={setState} busy={!!busy} setError={setError} onRestore={restoreWorkspace} />
          : tab === "pipeline" ? <PipelineEditorView state={state} openTabs={openTabs} activePipeline={activePipeline} monitorPipeline={monitorChatPipeline} busy={!!busy} generatingPipeline={generatingPipeline} ready={ready}
            canUndo={canUndo} canRedo={canRedo} onRedo={redoGraph} onSelectPipeline={selectPipeline} onCloseTab={closeTab} onRename={updatePipelineName} onEditDetails={() => { setSelectedId(null); setInspectorOpen(true); }}
            onUndo={undoGraph} onDelete={deletePipeline} onSave={savePipeline} changeGraph={changeGraph} onDeselect={() => setSelectedId(null)}
            canvasGraph={canvasGraph} selectedId={selectedId} onSelect={(id) => { setSelectedId(id); if (id) setInspectorOpen(true); }} activeNodeId={activeNodeId} nodeStatuses={nodeStatuses} outputs={outputs} runStats={canvasRun}
            onAddModel={() => setModelEditor("new")} onAddNode={addNode} />
          : <ChatView state={state} conversation={conversation} busy={busy} ready={ready} status={status} setStatus={setStatus} onChange={updateConversation}
            usesPipeline={chatUsesPipeline} pipeline={chatPipeline} pipelineUnsaved={chatPipelineUnsaved} savedPipelines={savedPipelines} model={chatModel}
            artifactPanelOpen={artifactPanelOpen} setArtifactPanelOpen={setArtifactPanelOpen} onDeleteArtifact={deleteArtifact}
            onCreateConversation={createConversation} onAddModel={() => setModelEditor("new")} onSend={(retry) => void sendMessage(retry)} onStop={stop}
            attachments={currentAttachments} extractingFile={extractingFile} onAttachFile={(file) => void attachFile(file)} onRemoveAttachment={removeAttachment}
            draft={draft} onDraftChange={(text) => { if (!conversation) startConversationWith(text); else setDraft(text); }}
            showMath={showMath} setShowMath={setShowMath} onInsertMath={insertMath} onOpenContext={() => setInspectorOpen(true)}
            contextTokens={contextTokens} contextWindow={chatWindow} excluded={nextFit?.excluded ?? 0} estimate={chatEstimate}
            endRef={endRef} draftRef={draftRef} attachmentRef={attachmentRef} />}
          <RunSummary run={runMetrics.run} />
          {storageLocked && <div className={s.storageLocked} role="alert">
            <span><strong>Your saved workspace could not be loaded, so nothing is being saved.</strong> It may be from a newer or older version of Whittle. Download it to keep a copy, then start fresh or restore a backup (Settings).</span>
            <span className={s.storageLockedActions}>
              <button type="button" onClick={downloadUnreadableStorage}>Download saved data</button>
              <button type="button" onClick={() => { unlockStorage(); setStatus("Started fresh. The unreadable data was kept in browser storage when there was room."); }}>Start fresh and save</button>
            </span>
          </div>}
          {changedElsewhere && !storageLocked && <div className={s.storageLocked} role="alert">
            <span><strong>Whittle is open in another tab, which saved changes to this workspace.</strong> This tab has stopped saving so it does not overwrite them. Reload to continue here.</span>
            <span className={s.storageLockedActions}><button type="button" onClick={() => window.location.reload()}>Reload</button></span>
          </div>}
          {error && <div className={s.error} role="alert"><span>{error}</span><button aria-label="Dismiss error" onClick={() => setError("")}>&times;</button></div>}
        </main>

        {inspectorOpen && (tab === "chat" || tab === "pipeline") && <aside className={s.inspector} aria-label={tab === "pipeline" ? "Block inspector" : tab === "chat" ? "Conversation context" : "Run settings"}>
          <div className={s.sidebarTitle}><span>{tab === "pipeline" ? "Inspector" : tab === "chat" ? "Context window" : "Run settings"}</span><button className={s.closeButton} onClick={() => setInspectorOpen(false)} aria-label="Close inspector">&times;</button></div>
          <div className={s.inspectorBody}>
            {tab === "pipeline" ? <PipelineInspector node={selectedNode} customBlock={selectedCustomBlock} state={state} activePipeline={activePipeline} busy={!!busy} running={busy === "chat"}
              changeGraph={changeGraph} onDeselect={() => setSelectedId(null)} onAddModel={() => setModelEditor("new")} onEditCustomBlock={setCustomBlockEditor}
              onDetailsChange={updatePipelineDetails} workerInputs={selectedWorkerInputs} output={selectedOutput} graphErrors={graphErrors} />
            : conversation ? <ChatContextInspector conversation={conversation} state={state} busy={!!busy} onChange={updateConversation} contextTokens={contextTokens} contextRatio={contextRatio}
              outputTokens={chatOutputTokens} contextWindow={chatWindow} usesPipeline={chatUsesPipeline} pipeline={chatPipeline} pipelineModels={chatPipelineModels}
              pipelineInput={pipelineInput} nextContext={nextContext} hasContext={context.length > 0} draft={draft} showContext={showContext} onToggleContext={() => setShowContext(!showContext)} />
            : <p className={s.emptyNote}>Create a conversation to configure its system prompt and inspect context.</p>}
          </div>
        </aside>}
      </div>
      <footer className={s.statusbar} role="status"><span className={`${s.statusDot} ${busy ? s.workingDot : ""}`} /><span>{status}</span><span className={s.statusPrivacy}>Chats and model keys saved in this browser</span></footer>
      {modelEditor !== null && <ModelDialog key={modelEditor} existing={state.models.find((m) => m.id === modelEditor)} configuredModels={state.models} onSave={saveModel} onClose={() => setModelEditor(null)} onDelete={deleteModel} />}
      {customBlockEditor !== null && <CustomBlockDialog key={customBlockEditor} existing={state.customBlocks.find((block) => block.id === customBlockEditor)} models={state.models} onSave={saveCustomBlock} onClose={() => setCustomBlockEditor(null)} onDelete={deleteCustomBlock} />}
    </div>
  );
}
