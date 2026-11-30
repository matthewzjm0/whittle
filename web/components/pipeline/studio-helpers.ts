import { CHECK_OPERATOR_LABELS } from "@/lib/pipeline";
import type { CustomBlockDefinition, PipelineEvent, StudioModel } from "@/lib/pipeline";
import { MAX_OPEN_PIPELINES } from "./studio-state";
import type { SavedPipeline, StudioState } from "./studio-state";

/** Built-in blocks offered in the Pipelines palette. */
export const BLOCKS = [
  { type: "start", mark: "GO", label: "Start", detail: "Receive your input" },
  { type: "agent", mark: "AGT", label: "Agent", detail: "Call tools until answered" },
  { type: "condition", mark: "IF", label: "Condition", detail: "Branch on response text" },
  { type: "variable", mark: "x=", label: "Set variable", detail: "Keep or transform a value" },
  { type: "output", mark: "OUT", label: "Output", detail: "Return the final result" },
] as const;

export type ChatAttachment = { name: string; text: string };
export type WorkerInput = { branchId?: string; assignment: string; messages: NonNullable<PipelineEvent["messages"]> };
export const WORKER_INPUT_HISTORY = 10;

export function customBlockKind(block: CustomBlockDefinition) {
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

export function customBlockSummary(block: CustomBlockDefinition, models: StudioModel[]) {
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
export function withTabs(open: string[], add: string[]): string[] {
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
export function pipelineSearchText(pipeline: SavedPipeline, customBlocks: CustomBlockDefinition[]): string {
  const blockNames = pipeline.graph.nodes.flatMap((node) => node.customBlockId ? [customBlocks.find((block) => block.id === node.customBlockId)?.name ?? ""] : []);
  return [pipeline.name, pipeline.description ?? "", ...pipeline.graph.nodes.flatMap((node) => [node.label, node.prompt ?? "", node.value ?? "", node.variable ?? ""]), ...blockNames].join("\n").toLowerCase();
}

/** Marks the active pipeline saved with the editor's current graph, name and input. */
export function saveActivePipeline(prev: StudioState): StudioState {
  const active = prev.pipelines.find((pipeline) => pipeline.id === prev.activePipelineId);
  if (!active || active.saved) return prev;
  const name = prev.pipelineName.trim() || "Untitled pipeline";
  return { ...prev, pipelines: prev.pipelines.map((pipeline) => pipeline.id === prev.activePipelineId ? { ...pipeline, name, graph: prev.graph, input: prev.input, saved: true } : pipeline) };
}

/** Wall-clock time for event handlers (never called during render). */
export function wallClock(): number {
  return Date.now();
}

/** Parses an optional positive settings number; empty or invalid input clears the limit. */
export function positiveNumber(raw: string, max: number, integer: boolean): number | undefined {
  if (!raw.trim()) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const bounded = Math.min(max, integer ? Math.floor(value) : value);
  return bounded > 0 ? bounded : undefined;
}

/** API keys of the workspace's models and custom blocks, redacted from anything shown or copied. */
export function workspaceSecrets(state: StudioState): string[] {
  return [...state.models, ...state.customBlocks].flatMap((item) => item.apiKey ? [item.apiKey] : []);
}
