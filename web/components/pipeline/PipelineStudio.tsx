"use client";

import Link from "next/link";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { defaultGraph, DEFAULT_AGENT_STEPS, DEFAULT_DELEGATED_WORKERS, CHECK_OPERATOR_LABELS, checkTargetLabel, estimateRunCost, estimateTokens, formatEstimate, LIMITS, AUTO_STRATEGY_LABELS, formatTokenCost, reachableNodes, resolveDelegatedModels, validateGraph } from "@/lib/pipeline";
import type { CustomBlockDefinition, DelegationAuto, PipelineEvent, PipelineGraph, PipelineNode, StudioModel, TokenUsage } from "@/lib/pipeline";
import { Field } from "./Field";
import { ModelDialog } from "./ModelDialog";
import { CustomBlockDialog } from "./CustomBlockDialog";
import { PipelineCanvas } from "./PipelineCanvas";
import type { PipelineNodeStatus } from "./PipelineCanvas";
import { useRunStats } from "./useRunStats";
import { RunSummary } from "./RunSummary";
import { BlueprintGallery } from "./BlueprintGallery";
import { ChatMessageList } from "./ChatMessageList";
import { findLooseBlocks, looseBlocksWarning } from "./loose-blocks";
import { AutoPipelineGenerator } from "./AutoPipelineGenerator";
import { extractFileText } from "./file-input";
import { SHOW_PIPELINE_TEMPLATES } from "./feature-flags";
import { ArtifactPanel } from "./ArtifactPanel";
import { RunHistory } from "./RunHistory";
import { saveArtifact } from "./artifact-state";
import { extractHtmlDocument } from "./html-preview";
import type { GeneratedPipeline } from "./pipeline-generator";
import {
  applyResponseModeToCustomBlocks, applyResponseModeToGraph,
  resolveOutputTokens,
} from "./response-settings";
import { chatContext, formatPipelineChatInput, initialState, isPipelineSaved, newChatMessage, newConversation, restoreState, RUN_SETTING_LIMITS, serializeState, STORAGE_KEY, MAX_OPEN_PIPELINES, PIPELINE_TEXT_LIMITS } from "./studio-state";
import { fitChatContext } from "./fit-chat-context";
import { MathText } from "./math-text";
import { createPipelineFile, createPipelineMarkdown, importPipelineFile, pipelineFileName, pipelineMarkdownName, PIPELINE_FILE_MAX_CHARS } from "./pipeline-file";
import { encryptPipeline, findShareCode, packPipeline, unlockPipeline } from "./pipeline-pack";
import { BackgroundRunError, followBackgroundRun, getBackgroundRun, notifyRunFinished, resumeBackgroundRun, runBudgetFromSettings, startBackgroundRun, stopBackgroundRun } from "./background-run";
import type { RunSummary as BackgroundRunSummary } from "./background-run";
import { backgroundRunBody, chatFitOptions, chatPipelineGraph, resumeRunBody } from "./run-request";
import type { ChatMessage, Conversation, PendingRun, SavedPipeline, StudioState } from "./studio-state";
import s from "./studio.module.css";

const BLOCKS = [
  { type: "start", mark: "GO", label: "Start", detail: "Receive your input" },
  { type: "agent", mark: "AGT", label: "Agent", detail: "Call tools until answered" },
  { type: "condition", mark: "IF", label: "Condition", detail: "Branch on response text" },
  { type: "variable", mark: "x=", label: "Set variable", detail: "Keep or transform a value" },
  { type: "output", mark: "OUT", label: "Output", detail: "Return the final result" },
] as const;

function customBlockKind(block: CustomBlockDefinition) {
  switch (block.action.kind) {
    case "check": return "Check";
    case "model": return "Model step";
    case "template": return "Text template";
    case "math": return "Number operation";
    case "http": return "HTTP API";
    case "fetch": return "Fetch page";
    case "search": return "Web search";
    case "cost": return "Cost so far";
  }
}

function customBlockSummary(block: CustomBlockDefinition, models: StudioModel[]) {
  const action = block.action;
  switch (action.kind) {
    case "model": return `${models.find((model) => model.id === action.modelId)?.name ?? "Model unavailable"} · ${action.prompt || "No instructions"}`;
    case "template": return action.template || "Returns the rendered text template";
    case "math": return `${action.operation} ${action.operand}`;
    case "check": return `${CHECK_OPERATOR_LABELS[action.operator]}${action.value ? ` ${action.value}` : ""}${action.retries ? ` · ${action.retries} retries` : ""}`;
    case "http": return `${action.method} ${action.url}`;
    case "fetch": return `GET ${action.urlTemplate ?? "{{value}}"}`;
    case "search": return action.provider === "brave" ? "Brave Search" : `SearXNG · ${action.baseUrl}`;
    case "cost": return "Summarizes model usage costs accumulated so far";
  }
}

/** Adds tab ids (in order, without duplicates); beyond the limit the oldest tabs not being added are dropped. */
function withTabs(open: string[], add: string[]): string[] {
  const next = [...open];
  for (const id of add) if (id && !next.includes(id)) next.push(id);
  while (next.length > MAX_OPEN_PIPELINES) {
    const drop = next.findIndex((id) => !add.includes(id));
    if (drop < 0) break;
    next.splice(drop, 1);
  }
  return next;
}

/** Text a pipeline can be found by: its name, block names, instructions and the custom blocks it uses. */
function pipelineSearchText(pipeline: SavedPipeline, customBlocks: CustomBlockDefinition[]): string {
  const blockNames = pipeline.graph.nodes.flatMap((node) => node.customBlockId ? [customBlocks.find((block) => block.id === node.customBlockId)?.name ?? ""] : []);
  return [pipeline.name, pipeline.description ?? "", ...pipeline.graph.nodes.flatMap((node) => [node.label, node.prompt ?? "", node.value ?? "", node.variable ?? ""]), ...blockNames].join("\n").toLowerCase();
}

/** Marks the active pipeline saved with the editor's current graph, name and input. */
function saveActivePipeline(prev: StudioState): StudioState {
  const active = prev.pipelines.find((pipeline) => pipeline.id === prev.activePipelineId);
  if (!active || active.saved) return prev;
  const name = prev.pipelineName.trim() || "Untitled pipeline";
  return { ...prev, pipelines: prev.pipelines.map((pipeline) => pipeline.id === prev.activePipelineId ? { ...pipeline, name, graph: prev.graph, input: prev.input, saved: true } : pipeline) };
}

/** Wall-clock time for event handlers (never called during render). */
function wallClock(): number {
  return Date.now();
}

/** Parses an optional positive settings number; empty or invalid input clears the limit. */
function positiveNumber(raw: string, max: number, integer: boolean): number | undefined {
  if (!raw.trim()) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const bounded = Math.min(max, integer ? Math.floor(value) : value);
  return bounded > 0 ? bounded : undefined;
}

type ChatAttachment = { name: string; text: string };
type WorkerInput = { branchId?: string; assignment: string; messages: NonNullable<PipelineEvent["messages"]> };
const WORKER_INPUT_HISTORY = 10;

export function PipelineStudio() {
  const runMetrics = useRunStats();
  const [state, setState] = useState(initialState);
  const [ready, setReady] = useState(false);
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
  const requestRef = useRef<AbortController | null>(null);
  /** The background run this page is following, so Stop can stop it on the server. */
  const backgroundRunRef = useRef<string | null>(null);
  const userStoppedRef = useRef(false);
  const endRef = useRef<HTMLDivElement>(null);
  const attachmentRef = useRef<HTMLInputElement>(null);
  const pipelineImportRef = useRef<HTMLInputElement>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pastePassword, setPastePassword] = useState("");
  const [shareOpen, setShareOpen] = useState(false);
  const [sharePassword, setSharePassword] = useState("");
  const [pipelineSearch, setPipelineSearch] = useState("");
  const [starredOnly, setStarredOnly] = useState(false);
  /** Set by user edits to the active pipeline; autosave only saves what the user changed, never fresh imports. */
  const userEditRef = useRef(false);
  const [pasteText, setPasteText] = useState("");
  const draftRef = useRef<HTMLTextAreaElement>(null);
  const attachmentConversationRef = useRef<string | null>(null);
  const unparsedStorageRef = useRef<string | null>(null);
  const undoRef = useRef<PipelineGraph[]>([]);
  const undoCoalesceRef = useRef(false);
  const stateRef = useRef(state);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedStorageRef = useRef<string | null>(null);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      unparsedStorageRef.current = raw;
      // Browser persistence is loaded after hydration, never during server rendering.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (raw) setState(restoreState(raw));
      unparsedStorageRef.current = null;
    } catch { setStatus("Saved workspace could not be loaded and was left untouched. Browser storage may need manual recovery."); }
    setReady(true);
    // Chat is the default view; ?tab=pipeline|chat|settings pins a specific one for links and tests.
    const requested = new URLSearchParams(window.location.search).get("tab");
    if (requested === "pipeline" || requested === "chat" || requested === "runs" || requested === "settings") setTab(requested);
    return () => requestRef.current?.abort();
  }, []);

  const persist = useEffectEvent(() => {
    if (!ready || unparsedStorageRef.current !== null) return;
    const serialized = serializeState(stateRef.current);
    if (serialized === savedStorageRef.current) return;
    try {
      localStorage.setItem(STORAGE_KEY, serialized);
      savedStorageRef.current = serialized;
    } catch {
      setStatus("Browser storage is full or unavailable. Recent workspace changes may not be saved.");
    }
  });

  // Debounced writes: dragging a block or typing a name no longer serializes the workspace per event.
  useEffect(() => {
    stateRef.current = state;
    if (!ready || unparsedStorageRef.current !== null) return;
    persistTimerRef.current = setTimeout(() => { persistTimerRef.current = null; persist(); }, 400);
    return () => {
      if (persistTimerRef.current !== null) { clearTimeout(persistTimerRef.current); persistTimerRef.current = null; }
    };
  }, [ready, state]);

  // The pending debounce is flushed when the tab closes, hides, or the editor unmounts.
  useEffect(() => {
    const flush = () => {
      if (persistTimerRef.current !== null) { clearTimeout(persistTimerRef.current); persistTimerRef.current = null; }
      persist();
    };
    const onVisibilityChange = () => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      flush();
    };
  }, []);

  // Autosave: shortly after the user edits the active pipeline, save it. Imports and generated drafts stay
  // unsaved until edited or saved by hand, so their HTTP blocks are reviewed before Chat can run them.
  useEffect(() => {
    if (!ready || !state.autosavePipelines || busy || !userEditRef.current) return;
    const timer = setTimeout(() => {
      userEditRef.current = false;
      setState(saveActivePipeline);
    }, 1000);
    return () => clearTimeout(timer);
  }, [ready, busy, state.autosavePipelines, state.graph, state.pipelineName, state.input, state.activePipelineId]);

  const conversation = state.conversations.find((c) => c.id === state.activeConversationId);
  useEffect(() => { attachmentConversationRef.current = conversation?.id ?? null; }, [conversation?.id]);
  const activePipeline = state.pipelines.find((pipeline) => pipeline.id === state.activePipelineId) ?? state.pipelines[0];
  const openTabs = withTabs(state.openPipelineIds, [state.activePipelineId])
    .map((id) => state.pipelines.find((pipeline) => pipeline.id === id)).filter((pipeline): pipeline is SavedPipeline => !!pipeline);
  const pipelineQuery = pipelineSearch.trim().toLowerCase();
  const listedPipelines = state.pipelines
    .filter((pipeline) => (!starredOnly || pipeline.starred) && (!pipelineQuery || pipelineSearchText(pipeline, state.customBlocks).includes(pipelineQuery)))
    .sort((a, b) => Number(!!b.starred) - Number(!!a.starred));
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

  function pushUndo(previous: PipelineGraph, coalesce: boolean) {
    if (coalesce && undoCoalesceRef.current) return;
    undoRef.current = [...undoRef.current.slice(-49), previous];
    undoCoalesceRef.current = coalesce;
    setCanUndo(true);
  }

  function clearUndo() {
    // Switching away saves pending edits now, instead of dropping the autosave that was about to happen.
    if (userEditRef.current && state.autosavePipelines) setState(saveActivePipeline);
    userEditRef.current = false;
    undoRef.current = [];
    undoCoalesceRef.current = false;
    setCanUndo(false);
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

  function undoGraph() {
    if (requestRef.current || generatingPipeline) return;
    const previous = undoRef.current.pop();
    if (!previous) return;
    undoCoalesceRef.current = false;
    setCanUndo(undoRef.current.length > 0);
    setState((prev) => ({ ...prev, graph: previous, pipelines: prev.pipelines.map((pipeline) => pipeline.id === prev.activePipelineId ? { ...pipeline, graph: previous, saved: false } : pipeline) }));
    setSelectedId(null); setNodeStatuses({}); setOutputs({}); setError("");
    setStatus("Undid the last pipeline change.");
  }

  const handleUndoKey = useEffectEvent((event: KeyboardEvent) => {
    if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.key.toLowerCase() !== "z") return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("input, textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox']")) return;
    if (requestRef.current || generatingPipeline || !canUndo) return;
    event.preventDefault();
    undoGraph();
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

  function updateNode(patch: Partial<PipelineNode>) {
    if (!selectedNode || busy) return;
    changeGraph({ ...state.graph, nodes: state.graph.nodes.map((n) => n.id === selectedNode.id ? { ...n, ...patch } : n) });
  }

  function updateDelegated(patch: Partial<PipelineNode>, remove: Array<keyof PipelineNode> = []) {
    if (!selectedNode || busy) return;
    const nodes = state.graph.nodes.map((node) => {
      if (node.id !== selectedNode.id) return node;
      const next = { ...node, ...patch };
      for (const key of remove) delete next[key];
      return next;
    });
    changeGraph({ ...state.graph, nodes });
  }

  function setModelMode(mode: "single" | "orchestrator" | "worker" | "assembler") {
    if (!selectedNode || busy || (selectedNode.type !== "model" && selectedNode.type !== "delegated")) return;
    if (selectedNode.type === "model" && (selectedNode.modelMode ?? "single") === mode) return;
    if (selectedNode.type === "delegated" && !window.confirm("Convert this legacy Team block? Its internal worker settings will be removed. Connect Worker blocks to the new Orchestrator. You can undo this change.")) return;
    const leader = selectedNode.type === "delegated" ? resolveDelegatedModels(selectedNode, state.models).leader?.id : selectedNode.modelId;
    const next: PipelineNode = { ...selectedNode, type: "model", modelMode: mode, modelId: leader ?? state.models[0]?.id ?? "" };
    for (const key of ["leaderAuto", "leaderPool", "workerAuto", "workerPool", "workerModelIds", "validatorModelId", "maxWorkers"] as const) delete next[key];
    changeGraph({ ...state.graph, nodes: state.graph.nodes.map((node) => node.id === next.id ? next : node) });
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
    // New and duplicated pipelines are the user's own work, so autosave keeps them saved; imports are reviewed first.
    const pipeline = { id, name: name.slice(0, 100), graph, input: source?.input ?? "", saved: state.autosavePipelines };
    clearUndo();
    setState((prev) => ({ ...prev, pipelines: [...prev.pipelines, pipeline], activePipelineId: id, graph, pipelineName: pipeline.name, input: pipeline.input,
      openPipelineIds: withTabs(prev.openPipelineIds, [prev.activePipelineId, id]) }));
    setSelectedId(null); setNodeStatuses({}); setOutputs({}); setError(""); setSidebarOpen(false); setTab("pipeline");
    setStatus(source ? `Created a copy of "${source.name}".` : "Created a new pipeline.");
  }

  function pipelineFileText(): string {
    const secrets = [...state.models, ...state.customBlocks].flatMap((item) => item.apiKey ? [item.apiKey] : []);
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
      clearUndo();
      setState((prev) => ({ ...prev, models: result.models, customBlocks: result.customBlocks, pipelines: [...prev.pipelines, result.pipeline],
        activePipelineId: result.pipeline.id, graph: result.pipeline.graph, pipelineName: result.pipeline.name, input: result.pipeline.input,
        openPipelineIds: withTabs(prev.openPipelineIds, [prev.activePipelineId, result.pipeline.id]) }));
      setSelectedId(null); setNodeStatuses({}); setOutputs({}); setError(""); setSidebarOpen(false); setTab("pipeline");
      setPasteOpen(false); setPasteText("");
      const added = [
        result.addedModels.length ? `Added ${result.addedModels.length} model${result.addedModels.length === 1 ? "" : "s"} without API keys (${result.addedModels.join(", ")}); add keys before running.` : "",
        result.addedBlocks.length ? `Added ${result.addedBlocks.length} custom block${result.addedBlocks.length === 1 ? "" : "s"}.` : "",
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

  async function importPipeline(file: File | undefined) {
    if (!file || busy) return;
    if (file.size > PIPELINE_FILE_MAX_CHARS * 4) { setError("Pipeline file is larger than 2 MiB."); return; }
    importPipelineText(await file.text());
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

  function settleRunningNodes(status: "failed" | "stopped") {
    runMetrics.finish(status);
    setNodeStatuses((previous) => {
      const next = { ...previous };
      for (const [id, current] of Object.entries(next)) if (current === "running") next[id] = status;
      return next;
    });
  }

  function stop() {
    userStoppedRef.current = true;
    const runId = backgroundRunRef.current;
    if (runId) {
      // Keep following: the server reports the run as stopped, or delivers it if it had already finished.
      setStatus("Stopping the background run...");
      void stopBackgroundRun(runId).catch(() => setError("The background run could not be stopped. It may still be running on the server; try Stop again or use the Runs tab."));
      return;
    }
    requestRef.current?.abort();
    settleRunningNodes("stopped");
    setStatus("Stopped. No further pipeline steps will run.");
  }

  /** Applies one run event to the canvas, monitor and metrics. Returns the result on "complete"; throws on "error". */
  function applyPipelineEvent(event: PipelineEvent, graph: PipelineGraph, aborted: boolean): { text: string; usage?: TokenUsage } | undefined {
    runMetrics.record(event);
    if (event.type === "worker-input" && event.nodeId && typeof event.assignment === "string" && Array.isArray(event.messages)) {
      const nodeId = event.nodeId;
      const entry: WorkerInput = { branchId: event.branchId, assignment: event.assignment, messages: event.messages };
      setWorkerInputs((previous) => ({ ...previous, [nodeId]: [...(previous[nodeId] ?? []), entry].slice(-WORKER_INPUT_HISTORY) }));
    }
    if (event.type === "error") {
      if (event.nodeId) setNodeStatuses((previous) => ({ ...previous, [event.nodeId!]: aborted ? "stopped" : "failed" }));
      throw new Error(event.error || "Pipeline failed.");
    }
    if (event.type === "node-start") {
      setActiveNodeId(event.nodeId);
      if (event.nodeId) setNodeStatuses((previous) => ({ ...previous, [event.nodeId!]: "running" }));
      const node = graph.nodes.find((item) => item.id === event.nodeId);
      setStatus(node?.type === "delegated" ? `Planning and running workers: ${node.label}...` : `Running ${node?.label ?? "pipeline block"}...`);
    }
    if (event.type === "node-iteration") {
      const node = event.nodeId ? graph.nodes.find((item) => item.id === event.nodeId) : undefined;
      setStatus(`${node?.label ?? "Agent block"} · model call ${event.iteration ?? ""} ${event.tool ? `· ran tool ${event.tool}` : "· choosing next action"}...`.replace(/\s+/g, " "));
    }
    if (event.type === "node-complete" && event.nodeId) {
      setNodeStatuses((previous) => ({ ...previous, [event.nodeId!]: "complete" }));
      setOutputs((previous) => {
        const output = event.output ?? "";
        if (!event.branchId) return { ...previous, [event.nodeId!]: output };
        const branchOutput = `Branch ${event.branchId}:\n${output}`;
        return { ...previous, [event.nodeId!]: previous[event.nodeId!] ? `${previous[event.nodeId!]}\n\n${branchOutput}` : branchOutput };
      });
    }
    if (event.type === "complete") return { text: event.output ?? "", usage: event.usage };
    return undefined;
  }

  async function streamPipelineEvents(graph: PipelineGraph, customBlocks: CustomBlockDefinition[], input: string, maxOutputTokens: number, controller: AbortController): Promise<{ text: string; usage?: TokenUsage }> {
    const response = await fetch("/api/pipeline", {
      method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
      body: JSON.stringify({ mode: "pipeline", graph, models: state.models, customBlocks, input, maxOutputTokens, maxCheckRetries: state.maxCheckRetries, timeoutMs: state.providerTimeoutMs, budget: runBudgetFromSettings(state.runSettings) }),
    });
    if (!response.ok) throw new Error((await response.json()).error || `Request failed (${response.status}).`);
    if (!response.body) throw new Error("The pipeline did not return a result stream.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let result: { text: string; usage?: TokenUsage } | undefined;
    const consume = (line: string) => {
      if (!line.trim()) return;
      result = applyPipelineEvent(JSON.parse(line) as PipelineEvent, graph, controller.signal.aborted) ?? result;
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        let split: number;
        while ((split = buffer.indexOf("\n")) !== -1) { consume(buffer.slice(0, split)); buffer = buffer.slice(split + 1); }
        if (done) { consume(buffer); break; }
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    if (!result) throw new Error("Connection closed before the pipeline finished.");
    return result;
  }

  /**
   * Continues a run the server marked interrupted after a restart, by resending the request built
   * exactly as it was started (keys are never stored on the server). Returns when the run is
   * running again; throws a message suggesting a retry when it cannot continue.
   */
  async function resumeInterruptedRun(run: BackgroundRunSummary, conversationId: string, signal: AbortSignal): Promise<void> {
    const current = stateRef.current;
    const conversation = current.conversations.find((c) => c.id === conversationId);
    const body = conversation && run.maxOutputTokens !== undefined ? resumeRunBody(current, conversation, run.id, run.pipelineId, run.maxOutputTokens) : undefined;
    if (!body) throw new Error("The server restarted during this background run. It could continue from its last completed block, but its conversation or pipeline is no longer in this browser. Retry the last message to run it again.");
    setStatus(`The server restarted during "${run.pipelineName}". Resuming from the last completed block…`);
    try {
      await resumeBackgroundRun(body, signal);
    } catch (error) {
      if (!(error instanceof BackgroundRunError) || error.status >= 500 || error.status === 429) throw error;
      // Another tab may have resumed it first: then just keep following.
      const latest = await getBackgroundRun(run.id, Number.MAX_SAFE_INTEGER, signal).catch(() => undefined);
      if (latest?.run.status === "running") return;
      throw new Error(`The server restarted during this background run and it could not be resumed. ${error.message} Retry the last message to run it again.`);
    }
  }

  /** Follows a background run to its result, resuming it after a server restart; aborting the controller only stops following. */
  async function followRunToResult(runId: string, graph: PipelineGraph, controller: AbortController, conversationId: string): Promise<{ text: string; usage?: TokenUsage }> {
    let result: { text: string; usage?: TokenUsage } | undefined;
    let after = 0;
    for (let resumes = 0; ; resumes++) {
      const final = await followBackgroundRun(runId, (event) => {
        after = Math.max(after, event.seq);
        result = applyPipelineEvent(event, graph, controller.signal.aborted || userStoppedRef.current) ?? result;
      }, { signal: controller.signal, after });
      // The run record holds the complete output even when saved history clipped intermediate events.
      if (final.status === "completed") return final.output !== undefined ? { text: final.output, usage: final.usage ?? result?.usage } : result ?? { text: "" };
      if (final.status === "interrupted" && final.resumable && !userStoppedRef.current && resumes < 5) {
        await resumeInterruptedRun(final, conversationId, controller.signal);
        continue;
      }
      if (final.status === "interrupted") throw new Error(`${final.error || "The server stopped while this run was in progress."} Retry the last message to run it again.`);
      throw new Error(final.error || "The background run did not finish.");
    }
  }

  async function runPipelineInBackground(graph: PipelineGraph, customBlocks: CustomBlockDefinition[], input: string, maxOutputTokens: number,
    controller: AbortController, conversationId: string, pipeline: SavedPipeline): Promise<{ text: string; usage?: TokenUsage }> {
    // The ID is chosen here and recorded on the conversation before the request, so a reload or Stop while the
    // start request is in flight can still find (and stop or collect) the run.
    const runId = crypto.randomUUID();
    backgroundRunRef.current = runId;
    const pendingRun: PendingRun = { runId, startedAt: wallClock(), pipelineName: pipeline.name.slice(0, 128) };
    updateConversation({ pendingRun }, conversationId);
    await startBackgroundRun(backgroundRunBody(state, { graph, customBlocks, input, maxOutputTokens }, { runId, pipeline, conversationId }));
    if (userStoppedRef.current) void stopBackgroundRun(runId).catch(() => {});
    else setStatus(`Running "${pipeline.name}" in the background. You can close this tab; the reply will be here when you come back.`);
    return followRunToResult(runId, graph, controller, conversationId);
  }

  /** Appends a reply, captures an HTML artifact and reports status. Shared by live and reconnected runs. */
  function deliverReply(conversationId: string, messages: ChatMessage[], text: string, name: string, usage: TokenUsage | undefined, title: string) {
    const reply = newChatMessage("assistant", text, name, usage);
    setState((prev) => ({ ...prev, conversations: prev.conversations.map((c) => c.id === conversationId ? { ...c, messages: [...messages, reply] } : c) }));
    // A reply carrying a full HTML document becomes a versioned artifact for this conversation.
    const artifactHtml = extractHtmlDocument(text);
    if (artifactHtml && artifactHtml.length <= LIMITS.textChars) {
      setState((prev) => ({ ...prev, artifacts: saveArtifact(prev.artifacts, { conversationId, kind: "html", text: artifactHtml, title: title || "Untitled artifact" }).artifacts }));
      setArtifactPanelOpen(true);
    }
    setStatus(artifactHtml && artifactHtml.length > LIMITS.textChars ? "Response received, but the HTML artifact exceeds the size limit and was not saved." : "Response received.");
  }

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

  /** After a reload, picks up the newest background run whose reply has not arrived and follows it to the end. */
  // A run is resumed from history by marking its conversation pending and asking the effect below
  // to collect that conversation first; collecting resumes an interrupted run on its own.
  const historyResumeRef = useRef<{ conversationId: string; status: string } | null>(null);
  const [historyResumeTick, setHistoryResumeTick] = useState(0);

  /** Resumes an interrupted run from the Runs tab: it is collected into its conversation like a reconnected run. */
  function resumeFromHistory(run: BackgroundRunSummary) {
    const target = run.conversationId ? state.conversations.find((c) => c.id === run.conversationId) : undefined;
    if (!target) return;
    if (requestRef.current || busy) { setError("Wait for the current reply to finish, or stop it, before resuming another run."); return; }
    const pendingRun: PendingRun = { runId: run.id, startedAt: run.createdAt, pipelineName: run.pipelineName.slice(0, 128) };
    updateConversation({ pendingRun }, target.id);
    setState((previous) => ({ ...previous, activeConversationId: target.id }));
    setTab("chat");
    historyResumeRef.current = { conversationId: target.id, status: `Resuming the interrupted run of "${run.pipelineName}" from its last completed block…` };
    setHistoryResumeTick((tick) => tick + 1);
  }

  /**
   * After a reload, picks up the newest background run whose reply has not arrived and follows it
   * to the end, resuming it if a server restart interrupted it.
   */
  const resumePendingRun = useEffectEvent(async () => {
    if (requestRef.current) return;
    const current = stateRef.current;
    const preferred = historyResumeRef.current;
    historyResumeRef.current = null;
    const pending = current.conversations.find((c) => c.id === preferred?.conversationId && c.pendingRun)
      ?? current.conversations.filter((c) => c.pendingRun).sort((a, b) => b.pendingRun!.startedAt - a.pendingRun!.startedAt)[0];
    if (!pending?.pendingRun) return;
    const pendingRun = pending.pendingRun;
    const status = preferred?.conversationId === pending.id ? preferred.status : undefined;
    const { runId, pipelineName } = pendingRun;
    const conversationId = pending.id;
    const pipeline = current.pipelines.find((item) => item.id === pending.pipelineId);
    const graph: PipelineGraph = pipeline?.graph ?? { nodes: [], edges: [] };
    const controller = new AbortController(); requestRef.current = controller;
    backgroundRunRef.current = runId; userStoppedRef.current = false;
    let keepPending = false;
    setBusy("chat"); setError("");
    setStatus(status ?? `Reconnected to the background run of "${pipelineName}". It kept running while this page was closed.`);
    setActiveNodeId(undefined); setNodeStatuses({}); setOutputs({}); setWorkerInputs({}); setWorkerInputPipelineId(pipeline?.id ?? null);
    if (pipeline) runMetrics.begin(pipeline, current.customBlocks);
    try {
      const result = await followRunToResult(runId, graph, controller, conversationId);
      const messages = stateRef.current.conversations.find((c) => c.id === conversationId)?.messages ?? [];
      deliverReply(conversationId, messages, result.text, pipelineName, result.usage, pending.title);
      if (stateRef.current.runSettings.notifyBrowser) notifyRunFinished(`Whittle: "${pipelineName}" finished`, result.text);
    } catch (e) {
      if (controller.signal.aborted && !userStoppedRef.current) keepPending = true;
      else if (userStoppedRef.current) { settleRunningNodes("stopped"); setStatus("Background run stopped. You can retry the last message."); }
      else if (e instanceof BackgroundRunError && e.status === 404) {
        setError(wallClock() - pendingRun.startedAt < 120_000
          ? "This conversation's background run never reached the server (the page closed while it was starting). Retry the last message to run it."
          : "This conversation's background run is no longer on the server (it was deleted, pruned, or the run history folder was cleared). Retry the last message to run it again.");
        setStatus("Background run not found.");
      } else { settleRunningNodes("failed"); setError(e instanceof Error ? e.message : "The background run failed."); setStatus("Background run failed."); }
    } finally {
      if (!keepPending) updateConversation({ pendingRun: undefined }, conversationId);
      backgroundRunRef.current = null; userStoppedRef.current = false;
      requestRef.current = null; setBusy(null); setActiveNodeId(undefined);
      // Other conversations may also be waiting on background runs (for example from another tab): collect them next.
      if (!keepPending) setTimeout(() => { void resumePendingRun(); }, 500);
    }
  });

  useEffect(() => { if (ready) void resumePendingRun(); }, [ready, historyResumeTick]);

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
  const selectedDelegation = selectedNode?.type === "delegated" ? resolveDelegatedModels(selectedNode, state.models) : undefined;
  const leaderPool = selectedNode?.leaderPool ?? [];
  const workerPool = selectedNode?.workerPool ?? [];
  function updateRunSettings(patch: Partial<StudioState["runSettings"]>) {
    setState((previous) => {
      const next: Record<string, unknown> = { ...previous.runSettings, ...patch };
      for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
      return { ...previous, runSettings: next as StudioState["runSettings"] };
    });
  }

  async function setBrowserNotifications(enabled: boolean) {
    if (!enabled) { updateRunSettings({ notifyBrowser: false }); return; }
    if (typeof Notification === "undefined") { setError("This browser does not support notifications."); return; }
    const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
    if (permission !== "granted") { setError("Notifications are blocked for this site. Allow them in the browser's site settings to use this option."); return; }
    updateRunSettings({ notifyBrowser: true });
  }

  const settingsFields = <>
    <Field label="Max retries per Check" hint={`Maximum retries after a failed check (up to ${LIMITS.checkRetries}).`}>
      <input type="number" min={1} max={LIMITS.checkRetries} value={state.maxCheckRetries} disabled={!!busy}
        onChange={(event) => setState((previous) => ({ ...previous, maxCheckRetries: Math.max(1, Math.min(LIMITS.checkRetries, Number(event.target.value) || 1)) }))} />
    </Field>
    <Field label="Response detail" hint="Controls the level of detail requested from models."><select value={state.responseMode} disabled={!!busy} onChange={(event) => setState((previous) => ({ ...previous, responseMode: event.target.value as StudioState["responseMode"] }))}><option value="minimal">Minimal</option><option value="detailed">Detailed</option></select></Field>
    <label className={s.checkboxField}><input type="checkbox" checked={state.autosavePipelines} disabled={!!busy}
      onChange={(event) => setState((previous) => ({ ...previous, autosavePipelines: event.target.checked }))} /> Autosave pipelines</label>
    <small className={s.settingsNote}>Pipeline edits are saved about a second after you stop. Imported pipelines stay unsaved until you edit or save them, so you can review them before they can run.</small>
    <fieldset className={s.settingsGroup} aria-label="Background runs">
      <legend>Background runs</legend>
      <label className={s.checkboxField}><input type="checkbox" checked={state.runSettings.background} disabled={!!busy}
        onChange={(event) => updateRunSettings({ background: event.target.checked })} /> Run pipeline chats in the background</label>
      <small className={s.settingsNote}>The server keeps running the pipeline if you close or reload this tab, and the reply appears when you come back. History (without API keys) is saved on the server in its run history folder. The limits below apply to every pipeline run, in the background or not.</small>
      <Field label="Run cost limit (USD)" hint="Stops a run once its cost reaches this. Needs provider-reported cost or per-token prices on each model; otherwise the run stops at its first model call. Leave empty for no limit.">
        <input type="number" min={0.01} step={0.01} max={RUN_SETTING_LIMITS.maxCostUsd} placeholder="No limit" value={state.runSettings.maxCostUsd ?? ""} disabled={!!busy}
          onChange={(event) => updateRunSettings({ maxCostUsd: positiveNumber(event.target.value, RUN_SETTING_LIMITS.maxCostUsd, false) })} />
      </Field>
      <Field label="Run model-call limit" hint={`Stops a run before it makes more model calls than this (up to ${LIMITS.pipelineModelCalls}).`}>
        <input type="number" min={1} max={RUN_SETTING_LIMITS.maxModelCalls} placeholder="No limit" value={state.runSettings.maxModelCalls ?? ""} disabled={!!busy}
          onChange={(event) => updateRunSettings({ maxModelCalls: positiveNumber(event.target.value, RUN_SETTING_LIMITS.maxModelCalls, true) })} />
      </Field>
      <Field label="Run time limit (minutes)" hint="Stops a run after this much wall-clock time. Useful for overnight loops.">
        <input type="number" min={1} max={RUN_SETTING_LIMITS.maxDurationMinutes} placeholder="No limit" value={state.runSettings.maxDurationMinutes ?? ""} disabled={!!busy}
          onChange={(event) => updateRunSettings({ maxDurationMinutes: positiveNumber(event.target.value, RUN_SETTING_LIMITS.maxDurationMinutes, true) })} />
      </Field>
      <Field label="Completion webhook URL" hint="Optional HTTPS URL that receives a JSON summary (status, cost, the first 2000 characters of the output) when a background run finishes, e.g. an ntfy.sh topic or a chat webhook. Saved in this browser.">
        <input type="url" inputMode="url" placeholder="https://..." maxLength={2048} value={state.runSettings.webhookUrl ?? ""} disabled={!!busy}
          onChange={(event) => updateRunSettings({ webhookUrl: event.target.value.trim() || undefined })} />
      </Field>
      <label className={s.checkboxField}><input type="checkbox" checked={state.runSettings.notifyBrowser} disabled={!!busy}
        onChange={(event) => { void setBrowserNotifications(event.target.checked); }} /> Browser notification when a background run finishes</label>
    </fieldset>
    <details><summary>Advanced</summary>
    <Field label="Output token reservation" hint="Auto reserves up to 4096 tokens per pipeline call (at most half the model window), or 512 for Minimal / 4096 for Detailed direct chat, clamped to estimated remaining context. Longer pipeline outputs can increase costs. Manual uses the specified maximum."><select value={state.outputTokensMode} disabled={!!busy} onChange={(event) => setState((previous) => ({ ...previous, outputTokensMode: event.target.value as StudioState["outputTokensMode"] }))}><option value="auto">Auto (as needed)</option><option value="manual">Manual</option></select></Field>
    <Field label="Provider timeout" hint="Maximum wait for a single provider response, including thinking time. Free model pools can exceed two minutes on large generations; raise this if blocks fail after exactly 120s."><select value={state.providerTimeoutMs} disabled={!!busy} onChange={(event) => setState((previous) => ({ ...previous, providerTimeoutMs: Number(event.target.value) }))}><option value={LIMITS.providerTimeoutMs}>2 minutes (default)</option><option value={300000}>5 minutes</option><option value={LIMITS.providerTimeoutMaxMs}>10 minutes</option></select></Field>
    {state.outputTokensMode === "manual" && <Field label="Maximum output tokens" hint="Manual output cap for each request, shared by Pipeline and Chat."><input type="number" min={1} max={LIMITS.outputTokens} value={state.maxOutputTokens} disabled={!!busy} onChange={(event) => setState((previous) => ({ ...previous, maxOutputTokens: Math.max(1, Math.min(LIMITS.outputTokens, Number(event.target.value) || 1)) }))} /></Field>}
    </details>
  </>;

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
            <div className={s.pipelineLibrary}>
              <div className={s.sectionTitle}>Pipelines <span>{state.pipelines.length}</span></div>
              <div className={s.pipelineSearch}>
                <input aria-label="Search pipelines" placeholder="Search names, blocks, prompts..." value={pipelineSearch} onChange={(e) => setPipelineSearch(e.target.value)} />
                <button type="button" aria-pressed={starredOnly} aria-label="Show starred pipelines only" title="Show starred pipelines only" onClick={() => setStarredOnly((on) => !on)}>{starredOnly ? "\u2605" : "\u2606"}</button>
              </div>
              <div className={s.savedPipelineList}>{listedPipelines.map((pipeline) => <div key={pipeline.id} className={s.savedPipelineRow}>
                <button className={`${s.savedPipeline} ${pipeline.id === (monitorChatPipeline?.id ?? state.activePipelineId) ? s.savedPipelineActive : ""}`} disabled={!!busy || generatingPipeline} onClick={() => selectPipeline(pipeline)}>
                  <strong>{pipeline.name || "Untitled pipeline"}{!isPipelineSaved(pipeline) && " (unsaved)"}</strong><small>{pipeline.description || `${pipeline.graph.nodes.filter((node) => node.type === "model").length} model · ${pipeline.graph.nodes.filter((node) => node.type === "custom").length} custom · ${pipeline.graph.nodes.length} blocks`}</small>
                </button>
                <button type="button" className={`${s.starButton} ${pipeline.starred ? s.starred : ""}`} aria-pressed={!!pipeline.starred} aria-label={`${pipeline.starred ? "Unstar" : "Star"} ${pipeline.name || "Untitled pipeline"}`} onClick={() => toggleStar(pipeline.id)}>{pipeline.starred ? "\u2605" : "\u2606"}</button>
              </div>)}
              {listedPipelines.length === 0 && <p className={s.emptyNote}>{starredOnly && !pipelineQuery ? "No starred pipelines yet. Click a star to keep a pipeline at the top." : "No pipelines match this search."}</p>}</div>
              <div className={s.pipelineListActions}><button disabled={!!busy || generatingPipeline || !ready || state.pipelines.length >= 100} onClick={() => createPipeline(false)}>+ New pipeline</button><button disabled={!!busy || generatingPipeline || !ready || state.pipelines.length >= 100} onClick={() => createPipeline(true)}>Duplicate active</button></div>
              <div className={s.pipelineListActions}><button disabled={!!busy || generatingPipeline || !ready} onClick={exportPipeline} title="Download this pipeline as a .whittle.json file. API keys are not included.">Export pipeline</button><button disabled={!!busy || generatingPipeline || !ready} onClick={() => void copyPipelineAsText()} title="Copy a readable Markdown version to paste into a chat, email or note. API keys are not included.">Copy as text</button><button disabled={!!busy || generatingPipeline || !ready} aria-expanded={shareOpen} onClick={() => setShareOpen((open) => !open)} title="Copy a compact share code, optionally password-encrypted">Share code</button></div>
              <div className={s.pipelineListActions}><button disabled={!!busy || generatingPipeline || !ready} onClick={() => void publishToAgents()} title="Save this pipeline into the server's library so agents (Claude Code, OpenCode, others) can find and run it through MCP">Publish to agents</button></div>
              {shareOpen && <div className={s.pastePanel}>
                <input type="password" aria-label="Share code password" placeholder="Optional password (6+ characters) to encrypt" value={sharePassword} onChange={(e) => setSharePassword(e.target.value)} autoComplete="new-password" />
                <div className={s.pipelineListActions}><button disabled={!!busy || (sharePassword.length > 0 && sharePassword.length < 6)} onClick={() => void copyShareCode()}>{sharePassword ? "Copy encrypted code" : "Copy share code"}</button><button onClick={() => { setShareOpen(false); setSharePassword(""); }}>Cancel</button></div>
              </div>}
              <div className={s.pipelineListActions}><button disabled={!!busy || generatingPipeline || !ready || state.pipelines.length >= 100} onClick={() => pipelineImportRef.current?.click()} title="Add a pipeline from a .whittle.json, .md or .txt file">Import pipeline</button><button disabled={!!busy || generatingPipeline || !ready || state.pipelines.length >= 100} aria-expanded={pasteOpen} onClick={() => setPasteOpen((open) => !open)} title="Paste a shared pipeline (text or JSON)">Paste pipeline</button></div>
              {pasteOpen && <div className={s.pastePanel}>
                <textarea aria-label="Shared pipeline text" placeholder="Paste a shared Whittle pipeline: the whole message, a share code, or its JSON" value={pasteText} maxLength={PIPELINE_FILE_MAX_CHARS} onChange={(e) => setPasteText(e.target.value)} rows={5} />
                {findShareCode(pasteText)?.encrypted && <input type="password" aria-label="Pasted share code password" placeholder="Password for this share code" value={pastePassword} onChange={(e) => setPastePassword(e.target.value)} autoComplete="off" />}
                <div className={s.pipelineListActions}><button disabled={!pasteText.trim() || !!busy} onClick={() => void importPasted()}>Import pasted pipeline</button><button onClick={() => { setPasteOpen(false); setPasteText(""); setPastePassword(""); }}>Cancel</button></div>
              </div>}
              <input ref={pipelineImportRef} type="file" accept=".json,.md,.markdown,.txt,application/json,text/markdown,text/plain" hidden aria-label="Import pipeline file" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; void importPipeline(file); }} />
            </div>
            <p className={s.sidebarHint}>Click to add. Drag onto the canvas to place.</p>
            <div className={s.blockList}>{BLOCKS.map((block) => <button key={block.type} className={s.paletteItem} disabled={!!busy || generatingPipeline} draggable={!busy && !generatingPipeline}
              onDragStart={(e) => e.dataTransfer.setData("application/x-pipeline-node", JSON.stringify({ type: block.type }))} onClick={() => addNode(block.type)}>
              <span className={`${s.blockMark} ${s[block.type]}`}>{block.mark}</span><span><strong>{block.label}</strong><small>{block.detail}</small></span><span className={s.plus}>+</span>
            </button>)}</div>
            <div className={s.customBlockLibrary}>
              <div className={s.sectionTitle}>Custom blocks <span>{state.customBlocks.length}</span></div>
              <p className={s.customBlockHint}>Build reusable model, text, math, API, or cost steps. Model prompts do not browse automatically; HTTP blocks call only the API you configure.</p>
              {state.customBlocks.map((block) => <div className={s.customBlockRow} key={block.id}>
                <button className={s.customBlockAdd} title={`Add ${block.name} block`} disabled={!!busy || generatingPipeline} draggable={!busy && !generatingPipeline} onDragStart={(e) => e.dataTransfer.setData("application/x-pipeline-node", JSON.stringify({ type: "custom", customBlockId: block.id, label: block.name }))} onClick={() => addCustomBlock(block)}>
                  <span className={`${s.blockMark} ${s.customMark}`} aria-hidden="true">{block.action.kind === "model" ? "AI" : block.action.kind === "template" ? "TXT" : block.action.kind === "math" ? "123" : block.action.kind === "check" ? "CHK" : block.action.kind === "http" ? "API" : block.action.kind === "fetch" ? "GET" : block.action.kind === "search" ? "WEB" : "$"}</span><span><strong>{block.name}</strong><small>{customBlockKind(block)}</small></span>
                </button>
                <button className={s.modelSettings} disabled={!!busy || generatingPipeline} aria-label={`Edit custom block ${block.name}`} onClick={() => setCustomBlockEditor(block.id)}>Edit</button>
              </div>)}
              {state.customBlocks.length === 0 && <p className={s.emptyNote}>No custom steps yet. Create a model, text, math, HTTP, or cost block.</p>}
              <button className={s.addModel} disabled={!!busy || generatingPipeline || !ready || state.customBlocks.length >= 64} onClick={() => setCustomBlockEditor("new")}>+ Create custom block</button>
            </div>
          </> : tab === "settings" || tab === "runs" ? null : <>
            <button className={s.newChat} disabled={!!busy || !ready} onClick={createConversation}>+ New conversation</button>
            <input className={s.search} aria-label="Search conversations" placeholder="Search conversations..." value={search} onChange={(e) => setSearch(e.target.value)} />
            <div className={s.conversationList}>
              {state.conversations.filter((c) => `${c.title} ${c.messages.map((m) => m.content).join(" ")}`.toLowerCase().includes(search.toLowerCase())).map((c) => <div key={c.id} className={`${s.conversationRow} ${c.id === conversation?.id ? s.activeConversation : ""}`}>
                <button disabled={!!busy} onClick={() => { setState((p) => ({ ...p, activeConversationId: c.id })); setDraft(""); setError(""); setSidebarOpen(false); }}><strong>{c.title}</strong><small>{c.messages.length} messages</small></button>
                <button className={s.deleteChat} disabled={!!busy} aria-label={`Delete ${c.title}`} onClick={() => {
                  if (!window.confirm(`Delete "${c.title}" and its messages?`)) return;
                  setState((p) => ({ ...p, conversations: p.conversations.filter((item) => item.id !== c.id), activeConversationId: p.activeConversationId === c.id ? p.conversations.find((item) => item.id !== c.id)?.id ?? null : p.activeConversationId }));
                }}>&times;</button>
              </div>)}
              {state.conversations.length === 0 && <p className={s.emptyNote}>Your conversations will appear here. Saved in this browser only.</p>}
            </div>
          </>}
          <div className={s.modelLibrary}>
            <div className={s.sectionTitle}>Your models <span>{state.models.length}</span></div>
            {state.models.map((model) => <div key={model.id} className={s.modelRow}>
              <button disabled={!!busy || generatingPipeline} draggable={tab === "pipeline" && !busy && !generatingPipeline} onDragStart={(e) => e.dataTransfer.setData("application/x-pipeline-node", JSON.stringify({ type: "model", modelId: model.id }))}
                onClick={() => tab === "pipeline" ? addNode("model", model.id) : conversation ? updateConversation({ modelId: model.id, pipelineId: null }) : setModelEditor(model.id)} title={tab === "pipeline" ? `Add ${model.name} block` : `Use ${model.name} directly`}>
                <span className={`${s.blockMark} ${s.model}`}>AI</span><span><strong>{model.name}</strong><small>{model.model}</small></span>
              </button><button className={s.modelSettings} disabled={!!busy || generatingPipeline} aria-label={`Edit ${model.name}`} onClick={() => setModelEditor(model.id)}>...</button>
            </div>)}
            {state.models.length === 0 && <p className={s.emptyNote}>No built-in models. Connect the models you want to use.</p>}
            <button className={s.addModel} disabled={!!busy || generatingPipeline || !ready || state.models.length >= LIMITS.models} onClick={() => setModelEditor("new")}>+ Add model</button>
          </div>
          <div className={s.storageActions}><span>Autosaved locally</span></div>
        </aside>

        <main className={s.main}>
          {tab === "runs" ? <>
            <div className={s.pageToolbar}>
              <div><span className={s.eyebrow}>BACKGROUND RUNS</span><h1>Run history</h1></div>
            </div>
            <RunHistory hasConversation={(id) => state.conversations.some((c) => c.id === id)}
              onOpenConversation={(id) => { if (busy) return; setState((previous) => ({ ...previous, activeConversationId: id })); setTab("chat"); }}
              canResume={(run) => !!run.conversationId && state.conversations.some((c) => c.id === run.conversationId) && state.pipelines.some((p) => p.id === run.pipelineId)}
              onResume={resumeFromHistory} />
          </> : tab === "settings" ? <>
            <div className={s.pageToolbar}>
              <div><span className={s.eyebrow}>WORKSPACE SETTINGS</span><h1>Run settings</h1></div>
            </div>
            <div className={s.settingsScroll}>
              <fieldset disabled={!!busy} className={`${s.fieldset} ${s.settingsPage}`} aria-label="Global run settings">
                {settingsFields}
              </fieldset>
            </div>
          </> : tab === "pipeline" ? <>
            {!monitorChatPipeline && <div className={s.pipelineTabs} role="tablist" aria-label="Open pipelines">
              {openTabs.map((pipeline) => <div key={pipeline.id} className={`${s.pipelineTab} ${pipeline.id === state.activePipelineId ? s.pipelineTabActive : ""}`}>
                <button role="tab" aria-selected={pipeline.id === state.activePipelineId} disabled={!!busy || generatingPipeline} onClick={() => selectPipeline(pipeline)} title={pipeline.description ? `${pipeline.name || "Untitled pipeline"}: ${pipeline.description}` : pipeline.name || "Untitled pipeline"}>
                  {pipeline.starred && <span className={s.tabStar} aria-hidden="true">{"\u2605"}</span>}
                  <span className={s.tabName}>{pipeline.name || "Untitled pipeline"}</span>
                  {!isPipelineSaved(pipeline) && <span className={s.tabDirty} aria-label="unsaved">{"\u25cf"}</span>}
                </button>
                {openTabs.length > 1 && <button className={s.tabClose} disabled={!!busy || generatingPipeline} aria-label={`Close ${pipeline.name || "Untitled pipeline"} tab`} onClick={() => closeTab(pipeline.id)}>&times;</button>}
              </div>)}
            </div>}
            <div className={s.pageToolbar}>
              {monitorChatPipeline
                ? <div><span className={s.eyebrow}>LIVE CHAT PIPELINE MONITOR</span><h1>{monitorChatPipeline.name}</h1></div>
                : <div><span className={s.eyebrow}>{isPipelineSaved(activePipeline) ? "SAVED" : "UNSAVED"} WORKFLOW &middot; {state.pipelines.length} TOTAL</span><input aria-label="Pipeline name" className={s.pipelineName} value={state.pipelineName} maxLength={100} disabled={!!busy} onChange={(e) => updatePipelineName(e.target.value)} />
                  <button type="button" className={s.pipelineDescription} onClick={() => { setSelectedId(null); setInspectorOpen(true); }} title="Edit the description and example input">{activePipeline?.description || "Add a description so agents know when to use this pipeline"}</button></div>}
              <div className={s.toolbarActions}>
                <button className={s.ghostButton} disabled={!!busy || generatingPipeline || !canUndo} onClick={undoGraph} title="Undo the last pipeline change (Ctrl+Z)">Undo</button>
                <button className={s.ghostButton} disabled={!!busy || generatingPipeline || !ready} title="Replace this pipeline's blocks with an empty Start-to-Output graph" onClick={() => { if (window.confirm("Reset this pipeline to an empty Start-to-Output graph? Models and conversations will be kept.")) { changeGraph(defaultGraph()); setSelectedId(null); } }}>Reset</button>
                <button className={s.deletePipelineButton} disabled={!!busy || generatingPipeline || !ready || state.pipelines.length <= 1} onClick={deletePipeline} title="Delete this pipeline">Delete pipeline</button>
                <button className={isPipelineSaved(activePipeline) ? s.ghostButton : s.primaryButton} disabled={!!busy || generatingPipeline || !ready} onClick={savePipeline} title="Save so this pipeline can run in Chat">Save</button>
              </div>
            </div>
            <PipelineCanvas graph={canvasGraph} models={state.models} customBlocks={state.customBlocks} selectedId={selectedId} onSelect={(id) => { setSelectedId(id); if (id) setInspectorOpen(true); }} onChange={changeGraph} activeNodeId={activeNodeId} nodeStatuses={nodeStatuses} outputs={outputs} runStats={canvasRun} disabled={!!busy || generatingPipeline || !ready} onAddModel={() => setModelEditor("new")} onAddNode={addNode} />
          </> : <>
            <div className={s.pageToolbar}>
              <div><span className={s.eyebrow}>PROMPTING WORKSPACE</span><h1>{conversation?.title || "Your next conversation"}</h1></div>
              <div className={s.chatExecution}>
                <label><span>Run with</span><select aria-label="Chat execution" disabled={!!busy || !conversation} value={conversation?.pipelineId ?? ""} onChange={(e) => updateConversation({ pipelineId: e.target.value || null })} className={s.modelSelect}>
                  <option value="">Direct model</option>{chatPipelineUnsaved && <option value={chatPipeline!.id} disabled>{chatPipeline!.name || "Untitled pipeline"} (unsaved)</option>}{savedPipelines.length > 0 && <optgroup label="Saved pipelines">{savedPipelines.map((pipeline) => <option key={pipeline.id} value={pipeline.id}>{pipeline.name || "Untitled pipeline"}</option>)}</optgroup>}
                </select></label>
                {!chatUsesPipeline && <label><span>Model</span><select aria-label="Chat model" disabled={!!busy || !conversation} value={conversation?.modelId ?? ""} onChange={(e) => updateConversation({ modelId: e.target.value })} className={s.modelSelect}>
                  <option value="">Choose a model</option>{state.models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                </select></label>}
                <button className={s.ghostButton} onClick={() => setArtifactPanelOpen((open) => !open)}>Artifacts ({state.artifacts.length})</button>
              </div>
            </div>
            <div className={s.chatDock}>
            <div className={s.chatColumn}>
            <div className={s.chatScroll}>
              {!conversation || conversation.messages.length === 0 ? <div className={s.chatWelcome}>
                <span className={s.welcomeMark}>_</span><span className={s.eyebrow}>A LITTLE ROOM TO THINK</span><h2>Start with a question.<br /><span>Keep the context.</span></h2>
                <p>Choose a saved pipeline or a single model. Each conversation keeps its own history, instructions, and execution choice.</p>
                {!conversation ? <button className={s.primaryButton} onClick={createConversation} disabled={!!busy || !ready}>+ New conversation</button> : state.models.length === 0 ? <button className={s.primaryButton} onClick={() => setModelEditor("new")}>+ Add your first model</button> : <p className={s.welcomeHint}>Choose how to run this conversation above, then type below.</p>}
              </div> : <ChatMessageList
                messages={conversation.messages}
                onCopy={(content) => { void navigator.clipboard.writeText(content).then(() => setStatus("Message copied.")).catch(() => setStatus("Clipboard unavailable in this browser.")); }}
                getSecrets={() => [...state.models, ...state.customBlocks].flatMap((item) => item.apiKey ? [item.apiKey] : [])}
              />}
              {busy === "chat" && <div className={s.thinking} role="status"><span />{status}</div>}
              <div ref={endRef} />
            </div>
            <div className={s.composerArea}>
              {chatPipelineUnsaved && <p role="status">This pipeline has unsaved changes. Save it in the Pipeline editor before sending or retrying, or select another execution option.</p>}
              {conversation?.messages.at(-1)?.role === "user" && !busy && <button className={s.retryButton} disabled={chatPipelineUnsaved} onClick={() => void sendMessage(true)}>Retry last message</button>}
              <form className={s.composer} onSubmit={(e) => { e.preventDefault(); void sendMessage(); }}>
                {currentAttachments.length > 0 && <div className={s.attachmentRow} role="list">{currentAttachments.map((file, index) => <span key={`${file.name}:${index}`} className={s.attachmentChip} role="listitem" aria-label={file.name}><span className={s.attachmentName} title={`${file.text.length.toLocaleString()} characters of extracted text`}>{file.name}</span><button type="button" aria-label={`Remove ${file.name}`} disabled={!!busy || extractingFile} onClick={() => removeAttachment(index)}>&times;</button></span>)}</div>}
                <textarea ref={draftRef} aria-label="Message" placeholder={conversation ? chatUsesPipeline ? "Message your pipeline..." : "Message your model..." : state.models.length ? "Type to start a new conversation..." : "Add a model, then type to start chatting"} value={draft} disabled={!ready || !!busy || extractingFile} maxLength={LIMITS.inputChars} onChange={(e) => { if (!conversation) startConversationWith(e.target.value); else setDraft(e.target.value); }} rows={3} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void sendMessage(); } }} />
                <input ref={attachmentRef} type="file" accept=".pdf,.docx,.txt,.md,.csv" aria-label="Choose file for chat" hidden onChange={(event) => void attachFile(event.target.files?.[0])} />
                <button type="button" className={s.ghostButton} disabled={!conversation || !!busy || extractingFile} onClick={() => attachmentRef.current?.click()}>{extractingFile ? "Reading file..." : "Attach file"}</button>
                <button type="button" className={s.ghostButton} disabled={!conversation || !!busy || extractingFile} aria-expanded={showMath} onClick={() => setShowMath((open) => !open)}>Math</button>
                {showMath && <div className={s.mathTools} aria-label="Math input tools">
                  <div className={s.mathButtons}>
                    {["±", "×", "÷", "≤", "≥", "≠", "∞", "π", "θ", "∑", "∫", "√"].map((symbol) => <button type="button" key={symbol} aria-label={`Insert ${symbol}`} disabled={!conversation || !!busy || extractingFile} onClick={() => insertMath(symbol)}>{symbol}</button>)}
                    <button type="button" disabled={!conversation || !!busy || extractingFile} onClick={() => insertMath("\\(", "\\)", "x^2")}>Inline formula</button>
                    <button type="button" disabled={!conversation || !!busy || extractingFile} onClick={() => insertMath("\\[", "\\]", "\\frac{a}{b}")}>Display formula</button>
                  </div>
                  <small>Type Unicode symbols or LaTeX using \( ... \), \[ ... \], $...$ or $$...$$. Select text before inserting a formula to wrap it.</small>
                  {draft && <div className={s.mathPreview}><strong>Preview</strong><div className={s.messageText}><MathText text={draft} /></div></div>}
                </div>}
                <div className={s.composerBottom}><span>{chatUsesPipeline ? chatPipeline?.name || "Pipeline unavailable" : chatModel?.name || "No model selected"}</span>{busy === "chat" ? <button type="button" className={s.stopButton} onClick={stop}>Stop</button> : <button className={s.sendButton} disabled={!!busy || extractingFile || (!draft.trim() && !currentAttachments.length) || !conversation || (chatUsesPipeline ? !chatPipeline || chatPipelineUnsaved : !chatModel)}>Send &uarr;</button>}</div>
              </form>
              <div className={s.composerNote}><button onClick={() => setInspectorOpen(true)}>Context: ~{contextTokens.toLocaleString()} tokens{chatWindow ? ` / ${chatWindow.toLocaleString()}` : ""}</button><span>Enter to send &middot; Shift+Enter for a new line</span></div>
              {!!nextFit?.excluded && <p role="status">{nextFit.excluded} older {nextFit.excluded === 1 ? "message is" : "messages are"} excluded from the next request to fit the selected history and context limits. They remain in the chat log.</p>}
              {chatEstimate && <p className={s.composerEstimate} aria-label="Estimated run cost">Rough run estimate: {formatEstimate(chatEstimate)} &middot; {chatEstimate.calls} {chatEstimate.calls === 1 ? "model call" : "model calls"} &middot; {chatEstimate.inputTokens.toLocaleString()} in / {chatEstimate.outputTokens.toLocaleString()} out</p>}
            </div>
            </div>
            {artifactPanelOpen && <ArtifactPanel key={state.artifacts.map((artifact) => `${artifact.id}:${artifact.updatedAt}:${artifact.versions.length}`).join("|")} artifacts={state.artifacts} activeConversationId={state.activeConversationId} onClose={() => setArtifactPanelOpen(false)} onDelete={deleteArtifact} getSecrets={() => [...state.models, ...state.customBlocks].flatMap((item) => item.apiKey ? [item.apiKey] : [])} />}
            </div>
          </>}
          <RunSummary run={runMetrics.run} />
          {error && <div className={s.error} role="alert"><span>{error}</span><button aria-label="Dismiss error" onClick={() => setError("")}>&times;</button></div>}
        </main>

        {inspectorOpen && (tab === "chat" || tab === "pipeline") && <aside className={s.inspector} aria-label={tab === "pipeline" ? "Block inspector" : tab === "chat" ? "Conversation context" : "Run settings"}>
          <div className={s.sidebarTitle}><span>{tab === "pipeline" ? "Inspector" : tab === "chat" ? "Context window" : "Run settings"}</span><button className={s.closeButton} onClick={() => setInspectorOpen(false)} aria-label="Close inspector">&times;</button></div>
          <div className={s.inspectorBody}>
            {tab === "pipeline" ? <>
              {selectedNode ? <fieldset disabled={!!busy} className={s.fieldset}>
                <span className={s.eyebrow}>{selectedNode.type === "delegated" ? "MODEL" : selectedNode.type.toUpperCase()} BLOCK</span>
                <Field label="Block name"><input value={selectedNode.label} maxLength={128} onChange={(e) => updateNode({ label: e.target.value })} /></Field>
                {(selectedNode.type === "model" || selectedNode.type === "delegated") && <Field label="Mode" hint={selectedNode.type === "delegated" ? "Legacy Team blocks cannot run. Convert this block to Orchestrator and connect Worker blocks." : "Orchestrators assign tasks to directly connected Worker blocks. Workers run in parallel; an Assembler combines their results."}><select value={selectedNode.type === "delegated" ? "legacy" : selectedNode.modelMode ?? "single"} onChange={(e) => { if (e.target.value !== "legacy") setModelMode(e.target.value as "single" | "orchestrator" | "worker" | "assembler"); }}>{selectedNode.type === "delegated" && <option value="legacy">Legacy Team (cannot run)</option>}<option value="single">Single model</option><option value="orchestrator">Orchestrator</option><option value="worker">Worker</option><option value="assembler">Assembler</option></select></Field>}
                {(selectedNode.type === "model" || selectedNode.type === "agent" || selectedNode.type === "delegated" || (selectedNode.type === "custom" && selectedCustomBlock?.action.kind === "model")) && <Field label="Reasoning effort" hint={selectedNode.type === "delegated" ? "Applies to all team calls. Support varies by model; reasoning uses output tokens and can increase cost." : "Support varies by model and provider. Reasoning uses output tokens and can increase cost."}>
                  <select value={selectedNode.effort ?? ""} onChange={(e) => updateNode({ effort: (e.target.value || undefined) as PipelineNode["effort"] })}>
                    <option value="">Provider default</option><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option><option value="xhigh">Xhigh</option><option value="max">Max</option>
                  </select>
                </Field>}
                {selectedNode.type === "agent" && <>
                  <Field label="Model"><select value={selectedNode.modelId ?? ""} onChange={(e) => updateNode({ modelId: e.target.value })}><option value="">Choose a model</option>{state.models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></Field>
                  <Field label="Instructions" hint="Optional. The block's input is always sent as the user message; the chosen model then decides which tools to call, if any."><textarea rows={6} maxLength={LIMITS.templateChars} placeholder="Describe the task the agent should work on..." value={selectedNode.prompt ?? ""} onChange={(e) => updateNode({ prompt: e.target.value })} /></Field>
                  <Field label="Max model calls in block" hint={`The step budget for the whole block (1-${LIMITS.agentMaxSteps}). The final answer is itself one call, so tool use gets at most one less. Exceeding it fails the run with an explicit error.`}><input type="number" min={1} max={LIMITS.agentMaxSteps} value={selectedNode.maxSteps ?? DEFAULT_AGENT_STEPS} onChange={(e) => updateNode({ maxSteps: Math.max(1, Math.min(LIMITS.agentMaxSteps, Math.floor(Number(e.target.value)) || 1)) })} /></Field>
                </>}
                {selectedNode.type === "model" && <>
                  <Field label="Model"><select value={selectedNode.modelId ?? ""} onChange={(e) => updateNode({ modelId: e.target.value })}><option value="">Choose a model</option>{state.models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></Field>
                  <Field label="Instructions" hint={selectedNode.modelMode === "orchestrator" ? `Connect Worker blocks directly to this block. Connected workers: ${state.graph.edges.filter((edge) => edge.from === selectedNode.id && state.graph.nodes.some((n) => n.id === edge.to && n.type === "model" && n.modelMode === "worker")).length}.` : selectedNode.modelMode === "worker" ? "Receives the assigned task and original input from its Orchestrator." : selectedNode.modelMode === "assembler" ? "Receives the joined worker results and combines them into a complete answer." : "Previous block output is always sent as the user message."}><textarea rows={6} maxLength={LIMITS.templateChars} placeholder="Summarize, review, transform..." value={selectedNode.prompt ?? ""} onChange={(e) => updateNode({ prompt: e.target.value })} /></Field>
                  {selectedNode.modelMode === "orchestrator" && <div className={s.delegationSection}><span className={s.delegationTitle}>Connected workers</span>{state.graph.edges.filter((edge) => edge.from === selectedNode.id).map((edge) => state.graph.nodes.find((n) => n.id === edge.to)).filter((n): n is PipelineNode => !!n && n.type === "model" && n.modelMode === "worker").map((worker) => <small key={worker.id}>{worker.label || "Worker"} · {state.models.find((model) => model.id === worker.modelId)?.name ?? "Model unavailable"}</small>)}</div>}
                </>}
                {selectedNode.type === "delegated" && <>
                  <Field label="Instructions" hint="Optional instructions for the leader and workers."><textarea rows={6} maxLength={LIMITS.templateChars} placeholder="Describe the task..." value={selectedNode.prompt ?? ""} onChange={(e) => updateNode({ prompt: e.target.value })} /></Field>
                  <div className={s.delegationSection}>
                    <span className={s.delegationTitle}>Leader</span>
                    <small>Plans worker roles and synthesizes their reports. Auto ranks your candidate list purely by token cost.</small>
                    <Field label="Leader mode"><select value={selectedNode.leaderAuto ?? "specific"} onChange={(e) => {
                      const value = e.target.value;
                      if (value === "specific") updateDelegated({ modelId: selectedNode.modelId ?? state.models[0]?.id ?? "" }, ["leaderAuto"]);
                      else updateDelegated({ leaderAuto: value as DelegationAuto, ...(leaderPool.length ? {} : { leaderPool: state.models.map((model) => model.id) }) }, ["modelId"]);
                    }}>
                      <option value="specific">Specific model</option>
                      <option value="cheap">Auto · cheapest</option>
                      <option value="value">Auto · cost effective</option>
                      <option value="performance">Auto · strongest</option>
                    </select></Field>
                    {selectedNode.leaderAuto === undefined
                      ? <Field label="Leader model"><select value={selectedNode.modelId ?? ""} onChange={(e) => updateDelegated({ modelId: e.target.value })}><option value="">Choose a model</option>{state.models.map((m) => <option key={m.id} value={m.id}>{m.name} · {formatTokenCost(m)}</option>)}</select></Field>
                      : <>
                        <details className={s.poolMenu}>
                          <summary>Choose the leader model list · {leaderPool.length} selected</summary>
                          <div className={s.poolList}>{state.models.map((model) => <label key={model.id} className={s.workerModelOption}>
                            <input type="checkbox" checked={leaderPool.includes(model.id)} onChange={(e) => updateDelegated({ leaderPool: e.target.checked ? [...leaderPool, model.id] : leaderPool.filter((id) => id !== model.id) })} />
                            <span><strong>{model.name}</strong><small>{model.model} · {formatTokenCost(model)}</small></span>
                          </label>)}
                            {state.models.length === 0 && <p>No models are configured yet.</p>}
                          </div>
                        </details>
                        <p className={s.resolvedNote}>Auto uses the <strong>{AUTO_STRATEGY_LABELS[selectedNode.leaderAuto]}</strong> candidate: {selectedDelegation?.leader?.name ?? "no usable candidates"}</p>
                      </>}
                  </div>
                  <div className={s.delegationSection}>
                    <span className={s.delegationTitle}>Workers</span>
                    <small>AI-created workers run in parallel. Auto picks one model for every worker from your candidate list.</small>
                    <Field label="Worker mode"><select value={selectedNode.workerAuto ?? "specific"} onChange={(e) => {
                      const value = e.target.value;
                      if (value === "specific") updateDelegated({ workerModelIds: selectedNode.workerModelIds?.length ? selectedNode.workerModelIds : state.models.map((model) => model.id) }, ["workerAuto"]);
                      else updateDelegated({ workerAuto: value as DelegationAuto, ...(workerPool.length ? {} : { workerPool: state.models.map((model) => model.id) }) }, ["workerModelIds"]);
                    }}>
                      <option value="specific">Specific models</option>
                      <option value="cheap">Auto · cheapest</option>
                      <option value="value">Auto · cost effective</option>
                      <option value="performance">Auto · strongest</option>
                    </select></Field>
                    {selectedNode.workerAuto === undefined
                      ? <div className={s.workerModelChooser}>
                        <span className={s.workerModelTitle}>Allowed worker models</span>
                        <small>The coordinator assigns each generated worker to one of these models.</small>
                        {state.models.map((model) => <label key={model.id} className={s.workerModelOption}>
                          <input type="checkbox" checked={(selectedNode.workerModelIds ?? []).includes(model.id)} onChange={(e) => {
                            const selected = (selectedNode.workerModelIds ?? []).filter((id) => state.models.some((item) => item.id === id));
                            updateDelegated({ workerModelIds: e.target.checked ? [...selected, model.id] : selected.filter((id) => id !== model.id) });
                          }} />
                          <span><strong>{model.name}</strong><small>{model.model} · {formatTokenCost(model)}</small></span>
                        </label>)}
                        {state.models.length === 0 && <><p>No models are configured yet.</p><button type="button" className={s.ghostButton} onClick={() => setModelEditor("new")}>+ Add a model</button></>}
                      </div>
                      : <>
                        <details className={s.poolMenu}>
                          <summary>Choose the worker model list · {workerPool.length} selected</summary>
                          <div className={s.poolList}>{state.models.map((model) => <label key={model.id} className={s.workerModelOption}>
                            <input type="checkbox" checked={workerPool.includes(model.id)} onChange={(e) => updateDelegated({ workerPool: e.target.checked ? [...workerPool, model.id] : workerPool.filter((id) => id !== model.id) })} />
                            <span><strong>{model.name}</strong><small>{model.model} · {formatTokenCost(model)}</small></span>
                          </label>)}
                            {state.models.length === 0 && <p>No models are configured yet.</p>}
                          </div>
                        </details>
                        <p className={s.resolvedNote}>Auto uses the <strong>{AUTO_STRATEGY_LABELS[selectedNode.workerAuto]}</strong> candidate: {selectedDelegation?.workers[0]?.name ?? "no usable candidates"}</p>
                      </>}
                  </div>
                  <div className={s.delegationSection}>
                    <span className={s.delegationTitle}>Validator</span>
                    <small>Reviews and corrects the coordinator&apos;s complete draft. This is static model review; code is not executed.</small>
                    <Field label="Validator model"><select value={selectedNode.validatorModelId ?? ""} onChange={(e) => updateDelegated({ validatorModelId: e.target.value || undefined })}>
                      <option value="">Use leader model{selectedDelegation?.leader ? ` · ${selectedDelegation.leader.name}` : ""}</option>
                      {state.models.map((m) => <option key={m.id} value={m.id}>{m.name} · {formatTokenCost(m)}</option>)}
                    </select></Field>
                  </div>
                  <Field label="Worker cap" hint={`Ceiling only. The leader chooses the exact count from 1 to ${selectedNode.maxWorkers ?? DEFAULT_DELEGATED_WORKERS}; the hard limit is ${LIMITS.delegatedWorkers}.`}><input type="number" min={1} max={LIMITS.delegatedWorkers} value={selectedNode.maxWorkers ?? DEFAULT_DELEGATED_WORKERS} onChange={(e) => updateNode({ maxWorkers: Math.max(1, Math.min(LIMITS.delegatedWorkers, Number(e.target.value) || 1)) })} /></Field>
                  <p className={s.delegationNote}>The leader plans parallel work and assembles a draft for the validator. Worker output requests share an 8,192-token budget; coordinator and validator requests are capped at 8,192 tokens each. Validation is text-only and cannot run code. Auto modes rank models by token cost. Each run uses one planning call, one per worker, one synthesis call, and one validator call; planning may retry once.</p>
                </>}
                {selectedNode.type === "condition" && <>
                  <Field label="Comparison"><select value={selectedNode.condition ?? "contains"} onChange={(e) => updateNode({ condition: e.target.value as PipelineNode["condition"] })}><option value="contains">Contains</option><option value="not-contains">Does not contain</option><option value="equals">Equals</option></select></Field>
                  <Field label="Literal text" hint="Case-sensitive. Matching output takes pass; otherwise fail. No invented confidence scores."><input value={selectedNode.value ?? ""} maxLength={LIMITS.templateChars} onChange={(e) => updateNode({ value: e.target.value })} /></Field>
                </>}
                {selectedNode.type === "check" && (() => {
                  const operator = selectedNode.checkOperator ?? "contains";
                  const variableTarget = operator === "var-equal" || operator === "var-gt" || operator === "var-lt";
                  return <>
                    <Field label="Test" hint="Runs against the previous block's output. The fail edge re-runs an earlier block until the test passes or this block's retry budget is spent.">
                      <select value={operator} onChange={(e) => updateNode({ checkOperator: e.target.value as PipelineNode["checkOperator"] })}>
                        {Object.entries(CHECK_OPERATOR_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                      </select>
                    </Field>
                    {operator !== "non-empty" && <Field label={checkTargetLabel(operator)} hint={variableTarget
                      ? "Name of an existing variable; the comparison is variable against the incoming output."
                      : "Case-sensitive. Matching output takes pass; otherwise fail."}><input value={selectedNode.value ?? ""} maxLength={variableTarget ? 64 : 2048} onChange={(e) => updateNode({ value: e.target.value })} /></Field>}
                    <Field label="Max retries on fail" hint={`Optional per-block retry budget for the fail edge, instead of the workspace default (${state.maxCheckRetries}). Leave blank to use the Settings value.`}>
                      <input type="number" min={1} max={LIMITS.checkRetries} value={selectedNode.checkRetries ?? ""} placeholder={`Settings default (${state.maxCheckRetries})`}
                        onChange={(e) => {
                          const text = e.target.value;
                          updateNode({ checkRetries: text === "" ? undefined : Math.max(1, Math.min(LIMITS.checkRetries, Number(text) || 1)) });
                        }} />
                    </Field>
                    {operator === "non-empty" && <p className={s.sidebarHint}>Non-empty passes when the previous output is not blank.</p>}
                  </>;
                })()}
                {selectedNode.type === "variable" && <>
                  <Field label="Variable name" hint="Use letters, numbers, and underscores. Start with a letter or underscore."><input value={selectedNode.variable ?? ""} maxLength={64} onChange={(e) => updateNode({ variable: e.target.value })} /></Field>
                  <Field label="Value template"><textarea rows={4} value={selectedNode.value ?? ""} maxLength={LIMITS.templateChars} onChange={(e) => updateNode({ value: e.target.value })} /></Field>
                </>}
                {selectedNode.type === "output" && <Field label="Output template (optional)" hint="Leave empty to return the previous value."><textarea rows={4} value={selectedNode.prompt ?? ""} maxLength={LIMITS.templateChars} onChange={(e) => {
                  const nodes = state.graph.nodes.map((n) => { if (n.id !== selectedNode.id) return n; const next = { ...n }; if (e.target.value) next.prompt = e.target.value; else delete next.prompt; return next; }); changeGraph({ ...state.graph, nodes });
                }} /></Field>}
                {selectedNode.type === "custom" && (selectedCustomBlock
                  ? <div className={s.customInspector}>
                    <span className={s.customType}>{customBlockKind(selectedCustomBlock)}</span>
                    <strong>{selectedCustomBlock.name}</strong>
                    <p>{customBlockSummary(selectedCustomBlock, state.models)}</p>
                    {selectedCustomBlock.action.kind === "model" && <><span className={s.customInstructionLabel}>Model instructions</span><pre>{selectedCustomBlock.action.prompt || "No additional instructions."}</pre><small>Conversation system instructions are prepended only for chat runs.</small></>}
                    <button type="button" className={s.ghostButton} onClick={() => setCustomBlockEditor(selectedCustomBlock.id)}>Edit custom block</button>
                  </div>
                  : <p className={s.emptyNote}>This custom block definition is missing. Restore it in the Custom blocks library before running the pipeline.</p>)}
                {selectedNode.type === "start" && <p className={s.emptyNote}>The pipeline input enters here. Connect this block to a model or another block to begin.</p>}
                {["model", "agent", "variable", "output"].includes(selectedNode.type) && <p className={s.templateHelp}>Templates: <code>{"{{input}}"}</code> original input, <code>{"{{value}}"}</code> previous output, or a named variable such as <code>{"{{result}}"}</code>. Blocks with saved output names store their output in those variables automatically.</p>}
                <button className={s.dangerButton} onClick={() => { changeGraph({ nodes: state.graph.nodes.filter((n) => n.id !== selectedId), edges: state.graph.edges.filter((e) => e.from !== selectedId && e.to !== selectedId) }); setSelectedId(null); }}>Delete block</button>
              </fieldset> : <fieldset disabled={!!busy} className={s.fieldset} aria-label="Pipeline details">
                <span className={s.eyebrow}>PIPELINE DETAILS</span>
                <Field label="Description" hint="One or two sentences on what this pipeline does and when to use it. Agents read this to choose a pipeline, and search uses it.">
                  <textarea rows={3} maxLength={PIPELINE_TEXT_LIMITS.description} placeholder="e.g. Turns a topic or outline into a 10-slide presentation (PPTX)." value={activePipeline?.description ?? ""} onChange={(e) => updatePipelineDetails({ description: e.target.value })} />
                </Field>
                <Field label="Example input" hint="A typical input. Agents shape their input like this; people see what to send.">
                  <textarea rows={4} maxLength={PIPELINE_TEXT_LIMITS.exampleInput} placeholder="e.g. Q3 results for the sales team: revenue up 12%, two new regions, hiring plan." value={activePipeline?.exampleInput ?? ""} onChange={(e) => updatePipelineDetails({ exampleInput: e.target.value })} />
                </Field>
                <p className={s.emptyNote}>Select a block to configure its model, instructions, or branching rules.</p>
              </fieldset>}
              {selectedWorkerInputs.length > 0 && <section className={s.workerInputs} aria-label="Worker input">
                <div className={s.sectionTitle}>Worker input <span>{busy === "chat" ? "LIVE" : "LAST RUN"}</span></div>
                <small>Last {WORKER_INPUT_HISTORY} requests per worker, kept in page memory for this run. Inputs can contain private conversation text.</small>
                {selectedWorkerInputs.map((entry, index) => <div key={`${index}:${entry.branchId ?? "1"}`} className={s.workerInputEntry}>
                  <strong>Assignment {index + 1}{entry.branchId ? ` · branch ${entry.branchId}` : ""}</strong>
                  <pre>{entry.assignment}</pre>
                  <details><summary>Full request prepared for worker</summary>{entry.messages.map((message, messageIndex) => <div key={messageIndex}><strong>{message.role === "system" ? "System instructions" : message.role === "user" ? "User input (task and original input)" : message.role}</strong><pre>{message.content}</pre></div>)}</details>
                </div>)}
              </section>}
              {selectedOutput !== undefined && <div className={s.stepOutput}><div className={s.sectionTitle}>Step output</div><pre>{selectedOutput || "(empty)"}</pre></div>}
              <div className={s.validation}><span className={s.sectionTitle}>Graph check</span>{graphErrors.length ? graphErrors.map((item) => <p key={item}>{item}</p>) : <p className={s.valid}>Connected and ready to run.</p>}<small>Only connected blocks execute. Conditions and Checks follow one branch. Check fail edges can loop back; retries are bounded by the Settings limit.</small></div>
            </> : conversation ? <>
              <fieldset disabled={!!busy} className={s.fieldset}>
                <Field label="Conversation title"><input value={conversation.title} maxLength={100} onChange={(e) => updateConversation({ title: e.target.value })} /></Field>
                <Field label="System prompt" hint="Sent at the start of each request in this conversation."><textarea value={conversation.system} maxLength={LIMITS.templateChars} rows={6} placeholder="How should the model respond?" onChange={(e) => updateConversation({ system: e.target.value })} /></Field>
                <Field label="Recent messages to include" hint={`${Math.max(0, conversation.messages.length - conversation.historyLimit)} older messages excluded from the next request. Logs are kept.`}><input type="number" min={1} max={200} value={conversation.historyLimit} onChange={(e) => updateConversation({ historyLimit: Math.max(1, Math.min(200, Number(e.target.value) || 1)) })} /></Field>
              </fieldset>
              <div className={s.contextCard}><div className={s.sectionTitle}>Next request <span>ESTIMATE</span></div><strong>~{contextTokens.toLocaleString()} <small>input tokens</small></strong><div className={s.meter}><span style={{ width: `${contextRatio}%`, background: contextRatio > 95 ? "#e5484d" : undefined }} /></div><p>{state.outputTokensMode === "auto" ? `Auto · up to ${chatOutputTokens.toLocaleString()} output tokens (${state.responseMode})` : `${chatOutputTokens.toLocaleString()} output tokens reserved per model call`}</p><p>{chatWindow ? `${chatWindow.toLocaleString()} token ${chatUsesPipeline ? "smallest configured model window" : "model window"}` : chatUsesPipeline ? "No model calls in the selected pipeline" : "Choose a model to set the window"}</p><small>{chatUsesPipeline ? `Includes the conversation history sent as pipeline input to ${chatPipeline?.name}. Pipeline steps may add context at runtime, so each call is checked again.` : "Includes your unsent draft."} Older messages are excluded when needed and remain in the chat log. Estimates are approximate.</small></div>
              <button className={s.ghostButton} onClick={() => setShowContext(!showContext)}>{showContext ? "Hide" : "Inspect"} request context</button>
              {showContext && <div className={s.contextPreview}>{chatUsesPipeline ? <>
                {conversation.system.trim() && <details><summary>Conversation instructions</summary><pre>{conversation.system}</pre></details>}
                  {chatPipelineModels.map(({ node, prompt, role }, index) => <details key={`${node.id}-${role}-${index}`}><summary>{node.label} · {role}</summary><pre>{[conversation.system.trim(), prompt].filter(Boolean).join("\n\n") || (role === "Coordinator" ? "Plans a worker team from the task at runtime." : role === "Worker model" ? "Worker role and assignment are generated by the coordinator at runtime." : "No system instructions")}</pre></details>)}
                <details open><summary>Pipeline input &middot; ~{estimateTokens([{ role: "user", content: pipelineInput }]).toLocaleString()} tokens</summary><pre>{pipelineInput}</pre></details>
              </> : nextContext.map((m, i) => <details key={i}><summary>{m.role} &middot; ~{estimateTokens([m]).toLocaleString()} tokens</summary><pre>{m.content}</pre></details>)}{context.length === 0 && !draft && <p className={s.emptyNote}>No context yet.</p>}</div>}
            </> : <p className={s.emptyNote}>Create a conversation to configure its system prompt and inspect context.</p>}
          </div>
        </aside>}
      </div>
      <footer className={s.statusbar} role="status"><span className={`${s.statusDot} ${busy ? s.workingDot : ""}`} /><span>{status}</span><span className={s.statusPrivacy}>Chats and model keys saved in this browser</span></footer>
      {modelEditor !== null && <ModelDialog key={modelEditor} existing={state.models.find((m) => m.id === modelEditor)} configuredModels={state.models} onSave={saveModel} onClose={() => setModelEditor(null)} onDelete={deleteModel} />}
      {customBlockEditor !== null && <CustomBlockDialog key={customBlockEditor} existing={state.customBlocks.find((block) => block.id === customBlockEditor)} models={state.models} onSave={saveCustomBlock} onClose={() => setCustomBlockEditor(null)} onDelete={deleteCustomBlock} />}
    </div>
  );
}
