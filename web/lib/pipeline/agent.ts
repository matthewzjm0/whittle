// Server-agnostic agent tool loop. The filesystem tool set is injected by lib/pipeline/http.ts
// (this module must never import node:fs so ./index stays browser-safe).
//
// Loop shape: seeded messages + tool specs go to the model; a reply with tool calls is executed
// one call at a time and its results are appended as tool messages; a reply with only text is the
// final answer. The step budget counts every model call, so at most maxSteps - 1 tool rounds.
// Budget exhaustion and context overflow fail explicitly; nothing is fabricated or retried here.
import type {
  AgentTools, Complete, CompletionResult, Message, ReasoningEffort, StudioModel, ToolSpec,
} from "./types";
import { checkAbort, LIMITS, PipelineError, safeError } from "./limits";
import { assertContext, validateCompletion, validateToolCalls, validateToolSpecs } from "./validation";

/** Progress event shape emitted for each model call inside the agent loop. */
export type AgentStepEvent = {
  type: "node-iteration";
  nodeId: string;
  branchId?: string;
  iteration: number;
  tool?: string;
};

export type AgentLoopResult = {
  output: string;
  completions: CompletionResult[];
  iterations: number;
};

export type AgentLoopOptions = {
  nodeId: string;
  /** Pipeline branch identifier included verbatim in step events. */
  branchId: string;
  model: StudioModel;
  /** Rendered block instructions; becomes the optional system message. */
  systemPrompt: string;
  /** Incoming pipeline value; becomes the seed user message. */
  input: string;
  specs: ToolSpec[];
  execute: AgentTools["execute"];
  maxSteps: number;
  maxOutputTokens: number;
  effort?: ReasoningEffort;
  complete: Complete;
  signal: AbortSignal;
};

/** Matches the provider's conservative tool-payload token estimate (JSON length / 3). */
function specTokens(specs: ToolSpec[]): number {
  return Math.ceil(JSON.stringify(specs).length / 3);
}

async function completeAgentStep(
  stage: string, complete: Complete, model: StudioModel, messages: Message[], maxOutputTokens: number,
  signal: AbortSignal, effort: ReasoningEffort | undefined, specs: ToolSpec[],
): Promise<CompletionResult> {
  try {
    return validateCompletion(await complete(model, messages, maxOutputTokens, signal, effort, specs));
  } catch (error) {
    const safe = safeError(error);
    const reason = safe.detail?.toLowerCase().replace(/[^a-z0-9.-]+/g, "-");
    throw new PipelineError(safe.code, ["agent", stage, reason].filter(Boolean).join("-"));
  }
}

export async function* runAgentLoop(options: AgentLoopOptions): AsyncGenerator<AgentStepEvent, AgentLoopResult> {
  const { nodeId, branchId, model, systemPrompt, input, specs, execute, maxSteps, maxOutputTokens, effort, complete, signal } = options;
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || maxSteps > LIMITS.agentMaxSteps) throw new PipelineError("request");
  validateToolSpecs(specs);
  const step = (iteration: number, tool?: string) => ({
    type: "node-iteration" as const, nodeId, iteration, ...(branchId === "1" ? {} : { branchId }), ...(tool ? { tool } : {}),
  });
  const messages: Message[] = [];
  if (systemPrompt.trim()) messages.push({ role: "system", content: systemPrompt });
  messages.push({ role: "user", content: input });
  const tokens = specTokens(specs);
  const completions: CompletionResult[] = [];
  let iteration = 0;
  for (;;) {
    assertContext(model, messages, maxOutputTokens, { allowToolMessages: true, extraInputTokens: tokens });
    checkAbort(signal);
    iteration += 1;
    yield step(iteration);
    const completion = await completeAgentStep(`step-${iteration}`, complete, model, messages, maxOutputTokens, signal, effort, specs);
    completions.push(completion);
    if (!completion.toolCalls) return { output: completion.text, completions, iterations: iteration };
    validateToolCalls(completion.toolCalls, "response");
    messages.push({ role: "assistant", content: completion.text, toolCalls: completion.toolCalls });
    for (const call of completion.toolCalls) {
      yield step(iteration, call.name);
      let result: string;
      try {
        result = await execute(call, signal);
      } catch (error) {
        const safe = safeError(error);
        if (safe.code === "cancelled") throw safe;
        result = "Error: the tool failed unexpectedly.";
      }
      if (result.length > LIMITS.textChars) throw new PipelineError("state");
      messages.push({ role: "tool", toolCallId: call.id, content: result });
    }
    checkAbort(signal);
    // The budget counts model calls; a round that just executed tools still needs a final call.
    if (iteration >= maxSteps) throw new PipelineError("agent");
  }
}
