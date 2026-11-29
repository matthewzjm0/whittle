import { LIMITS, estimateTokens } from "../../lib/pipeline";
import type { Message, StudioModel } from "../../lib/pipeline";
import { chatContext, formatPipelineChatInput } from "./studio-state";
import type { ChatMessage, Conversation } from "./studio-state";
import { applyResponseModeToMessages, resolveOutputTokens } from "./response-settings";
import type { OutputTokensMode, ResponseMode } from "./response-settings";

type Options = {
  pipeline: boolean;
  model?: StudioModel;
  pipelineModels: { model: StudioModel; prompt: string }[];
  responseMode: ResponseMode;
  outputTokensMode: OutputTokensMode;
  maxOutputTokens: number;
};

/** Keep the newest message intact, dropping only the oldest eligible history when necessary. */
export function fitChatContext(conversation: Conversation, messages: ChatMessage[], options: Options) {
  const candidates = messages.slice(-conversation.historyLimit);
  const fits = (selected: ChatMessage[], allowReducedOutput = false) => {
    const context = applyResponseModeToMessages(chatContext(conversation, selected), options.responseMode);
    const output = (tokens: number, window: number) => options.outputTokensMode === "auto" && !allowReducedOutput
      ? resolveOutputTokens("auto", options.maxOutputTokens, options.responseMode, 0, window, options.pipeline)
      : resolveOutputTokens(options.outputTokensMode, options.maxOutputTokens, options.responseMode, tokens, window, options.pipeline);
    if (options.pipeline) {
      const input = formatPipelineChatInput(context);
      if (input.length > LIMITS.inputChars) return false;
      return options.pipelineModels.every(({ model, prompt }) => {
        const request: Message[] = [
          ...(conversation.system.trim() || prompt ? [{ role: "system" as const, content: [conversation.system.trim(), prompt].filter(Boolean).join("\n\n") }] : []),
          { role: "user", content: input },
        ];
        const tokens = estimateTokens(request);
        return request.every((message) => message.content.length <= LIMITS.textChars)
          && request.reduce((sum, message) => sum + message.content.length, 0) <= LIMITS.stateChars
          && tokens + output(tokens, model.contextWindow) <= model.contextWindow;
      });
    }
    if (context.length > LIMITS.messages || context.some((message) => message.content.length > LIMITS.textChars)
      || context.reduce((sum, message) => sum + message.content.length, 0) > LIMITS.stateChars) return false;
    if (!options.model) return true;
    const tokens = estimateTokens(context);
    return tokens + output(tokens, options.model.contextWindow) <= options.model.contextWindow;
  };
  let start = 0;
  while (start < candidates.length - 1 && !fits(candidates.slice(start))) start++;
  const selected = candidates.slice(start);
  return {
    messages: applyResponseModeToMessages(chatContext(conversation, selected), options.responseMode),
    excluded: messages.length - selected.length,
    fits: fits(selected, true),
  };
}
