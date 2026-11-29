import type { CustomBlockDefinition, Message, PipelineGraph } from "../../lib/pipeline/types";

export type ResponseMode = "minimal" | "detailed";
export type OutputTokensMode = "auto" | "manual";

export const AUTO_OUTPUT_TOKENS = { minimal: 512, detailed: 4096 } as const;
export const AUTO_PIPELINE_OUTPUT_TOKENS = 4096;

export function responseModeInstruction(mode: ResponseMode): string {
  return mode === "minimal"
    ? "Response detail: Minimal. Keep explanations concise, but provide complete requested code and artifacts, including all functionality; never replace implementation with placeholders."
    : "Response detail: Detailed. Give a thorough, clearly structured answer with relevant context, examples, brief supporting rationale, and caveats. Avoid unsupported claims and repetition.";
}

function appendInstruction(prompt: string | undefined, instruction: string): string {
  return [prompt?.trim(), instruction].filter(Boolean).join("\n\n");
}

export function applyResponseModeToMessages(messages: Message[], mode: ResponseMode): Message[] {
  const result = [...messages];
  const systemIndex = result.findIndex((message) => message.role === "system");
  const instruction = responseModeInstruction(mode);
  if (systemIndex < 0) result.unshift({ role: "system", content: instruction });
  else result[systemIndex] = { ...result[systemIndex], content: appendInstruction(result[systemIndex].content, instruction) };
  return result;
}

export function applyResponseModeToGraph(graph: PipelineGraph, mode: ResponseMode): PipelineGraph {
  const instruction = responseModeInstruction(mode);
  return {
    ...graph,
    nodes: graph.nodes.map((node) => node.type === "model" || node.type === "agent" || node.type === "delegated"
      ? { ...node, prompt: appendInstruction(node.prompt, instruction) } : node),
  };
}

export function applyResponseModeToCustomBlocks(blocks: CustomBlockDefinition[], mode: ResponseMode): CustomBlockDefinition[] {
  const instruction = responseModeInstruction(mode);
  return blocks.map((block) => block.action.kind === "model"
    ? { ...block, action: { ...block.action, prompt: appendInstruction(block.action.prompt, instruction) } }
    : block);
}

export function resolveOutputTokens(mode: OutputTokensMode, manualTokens: number, responseMode: ResponseMode, inputTokens: number, contextWindow?: number, pipeline = false): number {
  if (mode === "manual") return manualTokens;
  const target = pipeline ? Math.min(AUTO_PIPELINE_OUTPUT_TOKENS, contextWindow === undefined ? AUTO_PIPELINE_OUTPUT_TOKENS : Math.max(1, Math.floor(contextWindow / 2))) : AUTO_OUTPUT_TOKENS[responseMode];
  if (contextWindow === undefined) return target;
  return Math.max(1, Math.min(target, Math.floor(contextWindow - inputTokens)));
}
