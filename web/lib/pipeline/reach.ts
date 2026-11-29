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
 * Edge ids that close a cycle relative to a depth-first walk from Start: the target is still on
 * the walk's stack (or is the source itself). These are the loop edges. They are excluded from
 * fan-in join counting and run solo when they arrive, so retry loops keep working; forward edges
 * inside a loop body stay counted, which is what lets a loop rejoin its workers every pass.
 */
export function backEdges(graph: PipelineGraph): Set<string> {
  const outgoing = new Map<string, Array<{ id: string; to: string }>>();
  for (const edge of graph.edges) outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), { id: edge.id, to: edge.to }]);
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  const back = new Set<string>();
  const start = graph.nodes.find((node) => node.type === "start");
  for (const root of [...(start ? [start] : []), ...graph.nodes]) {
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
