// Turns a pipeline into an ordered, plain step list that Claude Code can carry out itself with its own
// subagents (the "Run with Claude" mode), so model steps use the user's Claude plan instead of API keys.
// Pure: no model calls, no keys, no file access.
import { backEdges } from "../../lib/pipeline/reach";
import type { CustomBlockDefinition as CustomBlock, PipelineGraph, PipelineNode, StudioModel } from "../../lib/pipeline/types";

export type ClaudeModel = "opus" | "sonnet" | "haiku";

export type ClaudePlanStep = {
  step: number;
  id: string;
  label: string;
  kind: string;
  /** Step ids whose outputs feed this step, joined in this order with their labels. */
  inputs: string[];
  claude_model?: ClaudeModel;
  original_model?: string;
  swapped?: boolean;
  instructions?: string;
  details?: Record<string, unknown>;
  /** Where the flow goes next: `out`, or `pass` / `fail` for conditions and checks. */
  next: Record<string, string[]>;
};

export type ClaudePlan = {
  name: string;
  default_input: string;
  steps: ClaudePlanStep[];
  swaps: string[];
  unsupported: string[];
};

/** Anthropic models keep their family; anything else gets Haiku for workers and Sonnet otherwise. */
export function claudeModelFor(model: StudioModel | undefined, role: PipelineNode["modelMode"]): { model: ClaudeModel; swapped: boolean } {
  const name = `${model?.model ?? ""} ${model?.name ?? ""}`.toLowerCase();
  if (/claude|anthropic|opus|sonnet|haiku/.test(name) || model?.api === "anthropic") {
    if (name.includes("opus")) return { model: "opus", swapped: false };
    if (name.includes("haiku")) return { model: "haiku", swapped: false };
    if (name.includes("sonnet")) return { model: "sonnet", swapped: false };
  }
  return { model: role === "worker" ? "haiku" : "sonnet", swapped: true };
}

function kindOf(node: PipelineNode): string {
  if (node.type === "model") return node.modelMode && node.modelMode !== "single" ? node.modelMode : "model";
  return node.type;
}

function customDetails(block: CustomBlock | undefined): Record<string, unknown> {
  if (!block) return { missing: true };
  // HTTP header values may name credentials; only the shape is passed on.
  const safe = Object.fromEntries(Object.entries(block.action).filter(([key]) => !["headers", "authHeader", "authPrefix"].includes(key)));
  return { name: block.name, ...safe };
}

export function planForClaude(pipeline: { name: string; input: string; graph: PipelineGraph; models: StudioModel[]; customBlocks: CustomBlock[] }): ClaudePlan {
  const { graph } = pipeline;
  const back = backEdges(graph);
  const models = new Map(pipeline.models.map((model) => [model.id, model]));
  const blocks = new Map(pipeline.customBlocks.map((block) => [block.id, block]));
  const forward = graph.edges.filter((edge) => !back.has(edge.id));

  // Kahn's order over forward edges, ties broken by canvas position so the list reads left to right.
  const indegree = new Map(graph.nodes.map((node) => [node.id, 0]));
  for (const edge of forward) indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  const byPosition = (a: PipelineNode, b: PipelineNode) => a.x - b.x || a.y - b.y;
  const ready = graph.nodes.filter((node) => indegree.get(node.id) === 0 && node.type === "start");
  const order: PipelineNode[] = [];
  const seen = new Set<string>();
  while (ready.length) {
    ready.sort(byPosition);
    const node = ready.shift()!;
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    order.push(node);
    for (const edge of forward.filter((item) => item.from === node.id)) {
      const left = (indegree.get(edge.to) ?? 0) - 1;
      indegree.set(edge.to, left);
      if (left === 0) ready.push(graph.nodes.find((item) => item.id === edge.to)!);
    }
  }

  const stepNumber = new Map(order.map((node, index) => [node.id, index + 1]));
  const swaps: string[] = [];
  const unsupported: string[] = [];
  const steps = order.map((node, index): ClaudePlanStep => {
    const next: Record<string, string[]> = {};
    for (const edge of graph.edges.filter((item) => item.from === node.id)) (next[edge.port] ??= []).push(edge.to);
    const step: ClaudePlanStep = {
      step: index + 1,
      id: node.id,
      label: node.label,
      kind: kindOf(node),
      inputs: forward.filter((edge) => edge.to === node.id).map((edge) => edge.from).sort((a, b) => (stepNumber.get(a) ?? 0) - (stepNumber.get(b) ?? 0)),
      next,
    };
    if (node.type === "model" || node.type === "agent" || node.type === "delegated") {
      const model = models.get(node.modelId ?? "");
      const pick = claudeModelFor(model, node.modelMode);
      step.claude_model = pick.model;
      if (model) step.original_model = model.name;
      step.swapped = pick.swapped;
      if (pick.swapped) swaps.push(`${node.label}: ${model?.name ?? "no model"} → ${pick.model}`);
      if (node.prompt) step.instructions = node.prompt;
      const extra: Record<string, unknown> = {};
      if (node.modelMode === "orchestrator") extra.role = "Split the input into independent subtasks, one per connected worker, and write each worker's task.";
      if (node.modelMode === "worker") extra.role = "Do the subtask the orchestrator wrote for this worker. Workers that share an orchestrator run in parallel.";
      if (node.modelMode === "assembler") extra.role = "Combine all inputs into one final answer.";
      if (node.tools?.web) extra.web = true;
      if (node.tools?.files || node.type === "agent") extra.files = true;
      if (node.type === "delegated") unsupported.push(`${node.label}: delegated blocks run as a single Claude step`);
      if (Object.keys(extra).length) step.details = extra;
    } else if (node.type === "condition") {
      step.details = { test: node.condition ?? "contains", value: node.value ?? "" };
    } else if (node.type === "check") {
      step.details = { test: node.checkOperator ?? "contains", value: node.value ?? "", variable: node.variable, retries: node.checkRetries ?? 2 };
    } else if (node.type === "variable") {
      step.details = { variable: node.variable, value: node.value };
    } else if (node.type === "custom") {
      const block = blocks.get(node.customBlockId ?? "");
      step.details = customDetails(block);
      const kind = block?.action.kind;
      if (kind === "model") {
        const pick = claudeModelFor(models.get((block!.action as { modelId: string }).modelId), "single");
        step.claude_model = pick.model;
        step.swapped = pick.swapped;
      }
      if (kind === "http") unsupported.push(`${node.label}: HTTP API block; Claude may call it only if the user agrees`);
      if (kind === "cost") unsupported.push(`${node.label}: cost blocks have no meaning on a Claude plan; pass the input through`);
    }
    if (node.outputVariables?.length) step.details = { ...step.details, store_in: node.outputVariables };
    return step;
  });

  for (const node of graph.nodes) if (!seen.has(node.id)) unsupported.push(`${node.label}: not connected to Start; skipped`);
  return { name: pipeline.name, default_input: pipeline.input, steps, swaps, unsupported };
}

/**
 * A small text drawing of a pipeline for chat replies: steps top to bottom, parallel steps as a branch list,
 * and loops and branches spelled out. Built from the same order as the Claude plan.
 */
export function pipelineDiagram(plan: ClaudePlan): string {
  const byId = new Map(plan.steps.map((step) => [step.id, step]));
  const label = (step: ClaudePlanStep) => {
    const role = ["start", "output", "model"].includes(step.kind) ? "" : step.kind;
    const model = step.original_model ?? "";
    const tags = [role, model].filter(Boolean).join(" · ");
    return tags ? `${step.label} (${tags})` : step.label;
  };
  // Longest-path level over forward inputs, so steps that can run together share a level.
  const level = new Map<string, number>();
  for (const step of plan.steps) level.set(step.id, step.inputs.length ? Math.max(...step.inputs.map((id) => level.get(id) ?? 0)) + 1 : 0);
  const levels: ClaudePlanStep[][] = [];
  for (const step of plan.steps) (levels[level.get(step.id)!] ??= []).push(step);

  const lines: string[] = [];
  levels.forEach((group, index) => {
    if (index > 0) lines.push(group.length > 1 ? `   ↓ ${group.length} in parallel` : levels[index - 1].length > 1 ? "   ↓ joins" : "   ↓");
    if (group.length === 1) lines.push(label(group[0]));
    else group.forEach((step, i) => lines.push(`${i === group.length - 1 ? "└─" : "├─"} ${label(step)}`));
  });
  const notes: string[] = [];
  for (const step of plan.steps) {
    const name = (id: string) => byId.get(id)?.label ?? id;
    if (step.next.pass || step.next.fail) {
      const pass = (step.next.pass ?? []).map(name).join(", ") || "stop";
      const fail = (step.next.fail ?? []).map(name).join(", ") || "stop";
      notes.push(`${step.label}: pass → ${pass}; fail → ${fail}`);
    }
  }
  return [...lines, ...(notes.length ? ["", ...notes] : [])].join("\n");
}

/** Link that opens a library pipeline in the web app's editor (the app must be running). */
export function openInWhittleUrl(file: string, env: Record<string, string | undefined> = process.env): string {
  const base = (env.WHITTLE_WEB_URL?.trim() || "http://localhost:3000").replace(/\/+$/, "");
  return `${base}/builder?open=${encodeURIComponent(file)}`;
}
