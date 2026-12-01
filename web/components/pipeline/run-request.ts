// Builds the request for a pipeline chat run. A background run is started and, after a server
// restart, resumed with the same builder: the server only resumes when the resent request (minus
// keys) matches the one the run started with, so both paths must produce it the same way.
import { reachableModelCalls } from "../../lib/pipeline";
import type { CustomBlockDefinition, PipelineGraph } from "../../lib/pipeline";
import { applyResponseModeToCustomBlocks, applyResponseModeToGraph, responseModeInstruction } from "./response-settings";
import { formatPipelineChatInput } from "./studio-state";
import type { Conversation, SavedPipeline, StudioState } from "./studio-state";
import { fitChatContext } from "./fit-chat-context";
import { runBudgetFromSettings } from "./background-run";
import { webResearchRequest } from "./web-research-settings";

/** Model calls a conversation's pipeline makes, with the response-mode instruction each prompt gets. */
export function chatPipelineModels(state: StudioState, pipeline: SavedPipeline | undefined) {
  return pipeline ? reachableModelCalls(pipeline.graph, state.customBlocks, state.models)
    .flatMap((call) => {
      const model = state.models.find((item) => item.id === call.modelId);
      return model ? [{ ...call, prompt: [call.prompt, responseModeInstruction(state.responseMode)].filter(Boolean).join("\n\n"), model }] : [];
    }) : [];
}

/** Options that decide which history fits a conversation's next request. */
export function chatFitOptions(state: StudioState, conversation: Conversation | undefined, runPipeline?: SavedPipeline) {
  const pipeline = runPipeline ?? state.pipelines.find((item) => item.id === conversation?.pipelineId);
  return {
    pipeline: !!runPipeline || !!conversation?.pipelineId,
    model: state.models.find((item) => item.id === conversation?.modelId),
    pipelineModels: chatPipelineModels(state, pipeline),
    responseMode: state.responseMode,
    outputTokensMode: state.outputTokensMode,
    maxOutputTokens: state.maxOutputTokens,
  };
}

/** The pipeline graph and custom blocks as a chat runs them: conversation instructions and response mode applied. */
export function chatPipelineGraph(state: StudioState, conversation: Conversation, pipeline: SavedPipeline): { graph: PipelineGraph; customBlocks: CustomBlockDefinition[] } {
  const system = conversation.system.trim();
  const graphWithSystem: PipelineGraph = {
    ...pipeline.graph,
    nodes: pipeline.graph.nodes.map((node) => {
      if (!system) return node;
      if (node.type === "model" || node.type === "agent" || node.type === "delegated") {
        return { ...node, prompt: [system, node.prompt].filter(Boolean).join("\n\n") };
      }
      return node;
    }),
  };
  const customBlocks = applyResponseModeToCustomBlocks(state.customBlocks.map((block) => block.action.kind === "model" && system
    ? { ...block, action: { ...block.action, prompt: [system, block.action.prompt].filter(Boolean).join("\n\n") } }
    : block), state.responseMode);
  return { graph: applyResponseModeToGraph(graphWithSystem, state.responseMode), customBlocks };
}

export type PipelineRunPayload = { graph: PipelineGraph; customBlocks: CustomBlockDefinition[]; input: string; maxOutputTokens: number };

/** The run-start / run-resume body. Models go with their keys: the server never stores them. */
export function backgroundRunBody(state: StudioState, payload: PipelineRunPayload, meta: { runId: string; pipeline: SavedPipeline; conversationId: string }): Record<string, unknown> {
  const settings = state.runSettings;
  return {
    graph: payload.graph, models: state.models, customBlocks: payload.customBlocks, input: payload.input, maxOutputTokens: payload.maxOutputTokens,
    maxCheckRetries: state.maxCheckRetries, timeoutMs: state.providerTimeoutMs, budget: runBudgetFromSettings(settings),
    pipelineName: meta.pipeline.name.slice(0, 128), pipelineId: meta.pipeline.id.slice(0, 128), conversationId: meta.conversationId.slice(0, 128),
    runId: meta.runId, // Only a complete https URL is sent (the same rule as when settings are loaded), so a half-typed one never fails a run.
    ...(settings.webhookUrl && /^https:\/\/\S+$/i.test(settings.webhookUrl) ? { webhookUrl: settings.webhookUrl } : {}),
    ...webResearchField(state),
  };
}

/**
 * The run's `webResearch` field (workspace setting plus the memory-only Brave key), or nothing
 * when no provider is chosen. Also spread it into streamed (non-background) pipeline requests.
 */
export function webResearchField(state: Pick<StudioState, "webResearch">): { webResearch?: ReturnType<typeof webResearchRequest> } {
  const webResearch = webResearchRequest(state.webResearch);
  return webResearch ? { webResearch } : {};
}

/**
 * Rebuilds the body of a background run that is waiting for its reply, from the conversation as
 * it is now (its last message is still the one the run answers). Returns undefined when the
 * conversation's pipeline is gone. The server rejects it if anything that matters has changed.
 */
export function resumeRunBody(state: StudioState, conversation: Conversation, runId: string, pipelineId: string | undefined, maxOutputTokens: number): Record<string, unknown> | undefined {
  const pipeline = state.pipelines.find((item) => item.id === (pipelineId ?? conversation.pipelineId));
  if (!pipeline) return undefined;
  const fitted = fitChatContext(conversation, conversation.messages, chatFitOptions(state, conversation, pipeline));
  const { graph, customBlocks } = chatPipelineGraph(state, conversation, pipeline);
  return backgroundRunBody(state, { graph, customBlocks, input: formatPipelineChatInput(fitted.messages), maxOutputTokens }, { runId, pipeline, conversationId: conversation.id });
}
