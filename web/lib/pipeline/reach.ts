import { resolveDelegatedModels } from "./delegation";
import type { CustomBlockDefinition, PipelineGraph, PipelineNode, StudioModel } from "./types";

/** Blocks reachable from Start, following every outgoing edge regardless of branch condition. */
export function reachableNodes(graph: PipelineGraph): PipelineNode[] {
  const start = graph.nodes.find((node) => node.type === "start");
  if (!start) return [];
  const outgoing = new Map<string, string[]>();
  for (const edge of graph.edges) outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge.to]);
  const reachable = new Set<string>();
  const pending = [start.id];
  while (pending.length) {
    const id = pending.pop()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    pending.push(...(outgoing.get(id) ?? []));
  }
  return graph.nodes.filter((node) => reachable.has(node.id));
}

/**
 * Loop edges: the edges that close a cycle. They are excluded from fan-in join counting and run solo when they
 * arrive, so retry loops keep working; forward edges inside a loop body stay counted, which is what lets a loop
 * rejoin its workers every pass.
 *
 * The answer depends only on the graph, never on the order its edges are stored in:
 * 1. An edge into a block that every path from Start must pass through first (it dominates the edge's source) closes
 *    an ordinary loop: Check → Fix → back into Check, or Check fail → back to the block that feeds it.
 * 2. A loop that can be entered at more than one block has no such edge. There, a Check block's fail edge that is
 *    still on a cycle is the loop edge (it is the retry).
 * 3. Any cycle left is broken by a depth-first walk that visits edges in a fixed order (by target block id).
 */
export function backEdges(graph: PipelineGraph): Set<string> {
  const back = new Set<string>();
  const start = graph.nodes.find((node) => node.type === "start");
  const reachable = new Set(reachableNodes(graph).map((node) => node.id));
  if (start) {
    const preds = new Map<string, string[]>();
    for (const edge of graph.edges) {
      if (reachable.has(edge.from) && reachable.has(edge.to)) preds.set(edge.to, [...(preds.get(edge.to) ?? []), edge.from]);
    }
    const dominators = new Map<string, Set<string>>();
    for (const id of reachable) dominators.set(id, id === start.id ? new Set([id]) : new Set(reachable));
    for (let changed = true; changed;) {
      changed = false;
      for (const id of reachable) {
        if (id === start.id) continue;
        const sets = (preds.get(id) ?? []).map((pred) => dominators.get(pred)!);
        const next = new Set(sets.length ? [...sets[0]].filter((candidate) => sets.every((set) => set.has(candidate))) : []);
        next.add(id);
        if (next.size !== dominators.get(id)!.size) { dominators.set(id, next); changed = true; }
      }
    }
    for (const edge of graph.edges) if (dominators.get(edge.from)?.has(edge.to)) back.add(edge.id);
  }
  const reaches = (edges: PipelineGraph["edges"], from: string, to: string) => {
    const outgoing = new Map<string, string[]>();
    for (const edge of edges) outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge.to]);
    const seen = new Set<string>();
    const pending = [from];
    while (pending.length) {
      const id = pending.pop()!;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      pending.push(...(outgoing.get(id) ?? []));
    }
    return false;
  };
  const remaining = graph.edges.filter((edge) => !back.has(edge.id));
  for (const edge of remaining.filter((item) => item.port === "fail" && reaches(remaining, item.to, item.from))) back.add(edge.id);
  const outgoing = new Map<string, Array<{ id: string; to: string }>>();
  const ordered = graph.edges.filter((edge) => !back.has(edge.id)).sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : a.id < b.id ? -1 : 1));
  for (const edge of ordered) outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), { id: edge.id, to: edge.to }]);
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  const roots = [...graph.nodes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const root of [...(start ? [start] : []), ...roots]) {
    if ((color.get(root.id) ?? WHITE) !== WHITE) continue;
    color.set(root.id, GRAY);
    const stack: Array<{ id: string; index: number }> = [{ id: root.id, index: 0 }];
    while (stack.length) {
      const frame = stack[stack.length - 1]!;
      const edges = outgoing.get(frame.id) ?? [];
      if (frame.index >= edges.length) {
        color.set(frame.id, BLACK);
        stack.pop();
        continue;
      }
      const edge = edges[frame.index++]!;
      const target = color.get(edge.to) ?? WHITE;
      if (target === GRAY) back.add(edge.id);
      else if (target === WHITE) {
        color.set(edge.to, GRAY);
        stack.push({ id: edge.to, index: 0 });
      }
    }
  }
  return back;
}

export type ModelCall = { node: PipelineNode; modelId: string; prompt: string; role: string };

/** Model calls the UI can predict from the graph. Delegated workers are listed per configured model, not per runtime plan. */
export function reachableModelCalls(graph: PipelineGraph, customBlocks: readonly CustomBlockDefinition[], models: readonly StudioModel[]): ModelCall[] {
  return reachableNodes(graph).flatMap((node) => {
    if (node.type === "model" && node.modelId) return [{ node, modelId: node.modelId, prompt: node.prompt ?? "", role: "Model step" }];
    if (node.type === "agent" && node.modelId) return [{ node, modelId: node.modelId, prompt: node.prompt ?? "", role: "Agent step" }];
    if (node.type === "custom") {
      const definition = customBlocks.find((block) => block.id === node.customBlockId);
      if (definition?.action.kind === "model") return [{ node, modelId: definition.action.modelId, prompt: definition.action.prompt, role: "Custom model step" }];
    }
    if (node.type === "delegated") {
      const { leader, workers, validator } = resolveDelegatedModels(node, models);
      return [
        ...(leader ? [{ node, modelId: leader.id, prompt: node.prompt ?? "", role: "Coordinator" }] : []),
        ...[...new Set(workers.map((model) => model.id))].map((modelId) => ({ node, modelId, prompt: node.prompt ?? "", role: "Worker model" })),
        ...(validator ? [{ node, modelId: validator.id, prompt: "Static review and correction of the coordinator draft; code is not executed.", role: "Validator" }] : []),
      ];
    }
    return [];
  });
}
