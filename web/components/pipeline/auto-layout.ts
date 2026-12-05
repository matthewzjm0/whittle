import type { PipelineGraph } from "../../lib/pipeline/types";

const NODE_W = 240;
const NODE_H = 125;
const GAP_X = 70;
const GAP_Y = 40;

/** True when any two blocks would draw on top of each other (for example a pipeline an agent wrote by hand). */
export function blocksOverlap(graph: PipelineGraph): boolean {
  const nodes = graph.nodes;
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      if (Math.abs(nodes[i].x - nodes[j].x) < NODE_W && Math.abs(nodes[i].y - nodes[j].y) < NODE_H) return true;
    }
  }
  return false;
}

/**
 * Lays blocks out left to right by step depth (longest path from Start over forward edges; loop-back edges
 * are ignored), stacking blocks of the same depth top to bottom. Wire routing is reset.
 */
export function autoLayout(graph: PipelineGraph): PipelineGraph {
  const ids = new Set(graph.nodes.map((node) => node.id));
  const edges = graph.edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to));
  const depth = new Map<string, number>();
  const start = graph.nodes.find((node) => node.type === "start");
  // Depth-first longest path; an edge back onto the current path is a loop and is skipped.
  const visit = (id: string, d: number, path: Set<string>) => {
    if ((depth.get(id) ?? -1) >= d) return;
    depth.set(id, d);
    path.add(id);
    for (const edge of edges) if (edge.from === id && !path.has(edge.to)) visit(edge.to, d + 1, path);
    path.delete(id);
  };
  if (start) visit(start.id, 0, new Set());
  const maxDepth = Math.max(0, ...depth.values());
  const columns = new Map<number, string[]>();
  for (const node of graph.nodes) {
    const d = depth.get(node.id) ?? maxDepth + 1;
    columns.set(d, [...(columns.get(d) ?? []), node.id]);
  }
  const tallest = Math.max(...[...columns.values()].map((column) => column.length));
  const position = new Map<string, { x: number; y: number }>();
  for (const [d, column] of columns) {
    const offset = ((tallest - column.length) * (NODE_H + GAP_Y)) / 2;
    column.forEach((id, i) => position.set(id, { x: 40 + d * (NODE_W + GAP_X), y: 40 + offset + i * (NODE_H + GAP_Y) }));
  }
  return {
    nodes: graph.nodes.map((node) => ({ ...node, ...position.get(node.id)! })),
    edges: graph.edges.map((edge) => ({ id: edge.id, from: edge.from, to: edge.to, port: edge.port })),
  };
}
