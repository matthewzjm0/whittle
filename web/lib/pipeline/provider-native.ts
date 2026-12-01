// Pure request shaping and response parsing for the native Anthropic Messages and Google Gemini
// adapters. Transport, DNS pinning, timeouts and size caps live in provider.ts and are shared.
import { createHash } from "node:crypto";
import type { Message, ModelChoice, ToolCall, ToolSpec } from "./types";
import { LIMITS, PipelineError } from "./limits";

export const ANTHROPIC_VERSION = "2023-06-01";

type Usage = { input: unknown; output: unknown };
export type NativeResult = { text: string; toolCalls?: ToolCall[]; usage?: Usage };

function trimPath(pathname: string): string {
  return pathname.replace(/\/+$/, "");
}

function parseArguments(raw: string): object {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch { /* Malformed arguments from an earlier turn are sent as an empty object. */ }
  return {};
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function safeLabel(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : undefined;
}

// ---------------------------------------------------------------- Anthropic

/** `{base}/v1/messages`; a base already ending in /v1 or /v1/messages is accepted as-is. */
export function anthropicPath(pathname: string, route: "messages" | "models"): string {
  const base = trimPath(pathname).replace(/\/(?:messages|models)$/, "").replace(/\/v1$/, "");
  return `${base}/v1/${route}`;
}

export function anthropicHeaders(apiKey?: string): Record<string, string> {
  return { "anthropic-version": ANTHROPIC_VERSION, ...(apiKey ? { "x-api-key": apiKey } : {}) };
}

type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: object }
  | { type: "tool_result"; tool_use_id: string; content?: string };

/**
 * Reasoning effort is deliberately not mapped: extended thinking needs a token budget below
 * max_tokens, constrains other sampling settings and is unsupported on some models, so sending it
 * could turn a working call into a rejected one. Effort is therefore ignored for this API.
 */
export function anthropicPayload(model: string, messages: Message[], maxOutputTokens: number, tools?: ToolSpec[]): object {
  const system = messages.filter((message) => message.role === "system").map((message) => message.content).filter(Boolean).join("\n\n");
  const turns: Array<{ role: "user" | "assistant"; content: AnthropicBlock[] }> = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    const role = message.role === "assistant" ? "assistant" : "user";
    const blocks: AnthropicBlock[] = [];
    if (message.role === "tool") {
      // Results go back as tool_result blocks in a user turn; an empty result omits the optional content.
      blocks.push({ type: "tool_result", tool_use_id: message.toolCallId ?? "", ...(message.content ? { content: message.content } : {}) });
    } else {
      // The Messages API rejects empty text blocks.
      if (message.content) blocks.push({ type: "text", text: message.content });
      if (message.role === "assistant") {
        for (const call of message.toolCalls ?? []) blocks.push({ type: "tool_use", id: call.id, name: call.name, input: parseArguments(call.arguments) });
      }
    }
    if (!blocks.length) continue;
    // Consecutive turns of one role (for example several tool results) are merged into one turn.
    const previous = turns[turns.length - 1];
    if (previous?.role === role) previous.content.push(...blocks);
    else turns.push({ role, content: blocks });
  }
  return {
    model, max_tokens: maxOutputTokens, messages: turns,
    ...(system ? { system } : {}),
    ...(tools ? { tools: tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters })), tool_choice: { type: "auto" } } : {}),
  };
}

export function parseAnthropicResponse(raw: unknown, toolsOffered: boolean): NativeResult {
  const body = (raw ?? {}) as { content?: unknown; stop_reason?: unknown; usage?: Record<string, unknown> | null };
  if (body.stop_reason === "max_tokens") throw new PipelineError("response", "incomplete-completion");
  if (body.stop_reason === "refusal") throw new PipelineError("response", "blocked-refusal");
  if (!Array.isArray(body.content)) throw new PipelineError("response", "missing-text");
  let text = "";
  const toolCalls: ToolCall[] = [];
  for (const block of body.content as Array<Record<string, unknown> | null>) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") text += block.text;
    else if (block.type === "tool_use" && toolsOffered) {
      const input = block.input !== null && typeof block.input === "object" ? block.input : {};
      toolCalls.push({ id: block.id, name: block.name, arguments: JSON.stringify(input) } as ToolCall);
    }
  }
  const usage = body.usage && typeof body.usage === "object" ? {
    input: finite(body.usage.input_tokens) === undefined ? body.usage.input_tokens
      : (finite(body.usage.input_tokens) ?? 0) + (finite(body.usage.cache_creation_input_tokens) ?? 0) + (finite(body.usage.cache_read_input_tokens) ?? 0),
    output: body.usage.output_tokens,
  } : undefined;
  return { text, ...(toolCalls.length ? { toolCalls } : {}), ...(usage ? { usage } : {}) };
}

export function parseAnthropicModels(raw: unknown): ModelChoice[] {
  const data = (raw as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length > LIMITS.modelChoices) throw new PipelineError("response");
  const choices: ModelChoice[] = [];
  const ids = new Set<string>();
  for (const item of data as Array<Record<string, unknown> | null>) {
    const id = safeLabel(item?.id);
    if (!id || ids.has(id)) continue;
    ids.add(id);
    const choice: ModelChoice = { id, name: safeLabel(item?.display_name) ?? id };
    const limit = item?.max_input_tokens;
    if (Number.isSafeInteger(limit) && (limit as number) > 0 && (limit as number) <= LIMITS.contextTokens) choice.contextWindow = limit as number;
    choices.push(choice);
  }
  return choices;
}

// ---------------------------------------------------------------- Gemini

function geminiVersionRoot(pathname: string): string {
  const base = trimPath(pathname).replace(/\/models(?:\/[^/]*)?$/, "");
  return /\/v1(?:beta|alpha)?$/.test(base) ? base : `${base}/v1beta`;
}

/** `{base}/v1beta/models/{model}:generateContent`; the key travels in a header, never the URL. */
export function geminiGeneratePath(pathname: string, model: string): string {
  const id = model.replace(/^models\//, "");
  return `${geminiVersionRoot(pathname)}/models/${encodeURIComponent(id)}:generateContent`;
}

export function geminiModelsPath(pathname: string): string {
  return `${geminiVersionRoot(pathname)}/models?pageSize=1000`;
}

export function geminiHeaders(apiKey?: string): Record<string, string> {
  return apiKey ? { "x-goog-api-key": apiKey } : {};
}

const GEMINI_DROPPED_KEYWORDS = new Set(["$schema", "$id", "additionalProperties"]);

/**
 * Gemini's function schemas are an OpenAPI subset; drop JSON Schema keywords it rejects. Only schema
 * keywords are dropped: the keys of `properties` are parameter names and are kept whatever they are.
 */
export function geminiSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(geminiSchema);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (GEMINI_DROPPED_KEYWORDS.has(key)) continue;
    if (key === "properties" && child && typeof child === "object" && !Array.isArray(child)) {
      out[key] = Object.fromEntries(Object.entries(child).map(([name, schema]) => [name, geminiSchema(schema)]));
    } else out[key] = geminiSchema(child);
  }
  return out;
}

type GeminiPart = Record<string, unknown>;

/**
 * Some Gemini models attach a thought signature to function calls and require it back on the next
 * turn. Signatures are kept in adapter memory only, keyed by the synthesized call id.
 */
export class SignatureCache {
  private readonly entries = new Map<string, string>();
  private chars = 0;
  /** Bounded by entry count and by total characters, so one endpoint cannot fill server memory. */
  constructor(private readonly max = 1024, private readonly maxChars = 4 * 1024 * 1024) {}
  set(id: string, signature: string): void {
    const previous = this.entries.get(id);
    if (previous !== undefined) { this.chars -= previous.length; this.entries.delete(id); }
    if (signature.length > this.maxChars) return;
    this.entries.set(id, signature);
    this.chars += signature.length;
    while (this.entries.size > this.max || this.chars > this.maxChars) {
      const oldest = this.entries.keys().next().value as string;
      this.chars -= this.entries.get(oldest)!.length;
      this.entries.delete(oldest);
    }
  }
  get(id: string): string | undefined { return this.entries.get(id); }
}

/** Reasoning effort is not mapped for Gemini: thinking configuration differs per model and can be rejected. */
export function geminiPayload(messages: Message[], maxOutputTokens: number, tools?: ToolSpec[], signatures?: SignatureCache): object {
  const system = messages.filter((message) => message.role === "system").map((message) => message.content).filter(Boolean).join("\n\n");
  const callNames = new Map<string, string>();
  const contents: Array<{ role: "user" | "model"; parts: GeminiPart[] }> = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    const role = message.role === "assistant" ? "model" : "user";
    const parts: GeminiPart[] = [];
    if (message.role === "tool") {
      const name = callNames.get(message.toolCallId ?? "");
      // A tool result must name its function; an unmatched result is a malformed conversation.
      if (!name) throw new PipelineError("request");
      parts.push({ functionResponse: { name, response: { content: message.content } } });
    } else {
      if (message.content) parts.push({ text: message.content });
      if (message.role === "assistant") {
        for (const call of message.toolCalls ?? []) {
          callNames.set(call.id, call.name);
          const signature = signatures?.get(call.id);
          parts.push({ functionCall: { name: call.name, args: parseArguments(call.arguments) }, ...(signature ? { thoughtSignature: signature } : {}) });
        }
      }
    }
    if (!parts.length) continue;
    const previous = contents[contents.length - 1];
    if (previous?.role === role) previous.parts.push(...parts);
    else contents.push({ role, parts });
  }
  return {
    contents,
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    generationConfig: { maxOutputTokens },
    ...(tools ? {
      tools: [{ functionDeclarations: tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: geminiSchema(tool.parameters) })) }],
      toolConfig: { functionCallingConfig: { mode: "AUTO" } },
    } : {}),
  };
}

const GEMINI_BLOCKED = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "LANGUAGE"]);

/**
 * Gemini function calls carry no id on most models. The synthesized id is a hash of the request that
 * produced the reply, the part index, the function name and its arguments: stable for a replayed
 * reply, and distinct across turns because every later request contains the earlier ones.
 */
function geminiCallId(seed: string, index: number, name: string, args: string): string {
  return `call_${createHash("sha256").update(`${seed}\u0000${index}\u0000${name}\u0000${args}`).digest("hex").slice(0, 24)}`;
}

export function parseGeminiResponse(raw: unknown, toolsOffered: boolean, signatures?: SignatureCache, seed = ""): NativeResult {
  const body = (raw ?? {}) as { candidates?: unknown; promptFeedback?: { blockReason?: unknown } | null; usageMetadata?: Record<string, unknown> | null };
  const candidate = Array.isArray(body.candidates) ? body.candidates[0] as { content?: { parts?: unknown } | null; finishReason?: unknown } | undefined : undefined;
  if (!candidate) throw new PipelineError("response", body.promptFeedback?.blockReason ? "blocked-prompt" : "missing-text");
  const finish = candidate.finishReason;
  if (finish === "MAX_TOKENS") throw new PipelineError("response", "incomplete-completion");
  if (typeof finish === "string" && GEMINI_BLOCKED.has(finish)) throw new PipelineError("response", "blocked-safety");
  if (finish === "MALFORMED_FUNCTION_CALL" || finish === "UNEXPECTED_TOOL_CALL") throw new PipelineError("response", "invalid-tool-call");
  const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts as Array<Record<string, unknown> | null> : [];
  let text = "";
  const toolCalls: ToolCall[] = [];
  parts.forEach((part, index) => {
    if (!part || typeof part !== "object" || part.thought === true) return;
    if (typeof part.text === "string") text += part.text;
    const call = part.functionCall as { id?: unknown; name?: unknown; args?: unknown } | undefined;
    if (call && typeof call === "object" && toolsOffered) {
      const args = call.args !== null && typeof call.args === "object" ? call.args : {};
      const argumentText = JSON.stringify(args);
      const id = typeof call.id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(call.id)
        ? call.id : geminiCallId(seed, index, String(call.name), argumentText);
      if (typeof part.thoughtSignature === "string" && part.thoughtSignature.length <= 65_536) signatures?.set(id, part.thoughtSignature);
      toolCalls.push({ id, name: call.name, arguments: argumentText } as ToolCall);
    }
  });
  const meta = body.usageMetadata;
  const usage = meta && typeof meta === "object" ? {
    input: meta.promptTokenCount,
    output: finite(meta.candidatesTokenCount) === undefined && finite(meta.thoughtsTokenCount) === undefined
      ? meta.candidatesTokenCount : (finite(meta.candidatesTokenCount) ?? 0) + (finite(meta.thoughtsTokenCount) ?? 0),
  } : undefined;
  return { text, ...(toolCalls.length ? { toolCalls } : {}), ...(usage ? { usage } : {}) };
}

export function parseGeminiModels(raw: unknown): ModelChoice[] {
  const models = (raw as { models?: unknown } | null)?.models;
  if (models === undefined && raw && typeof raw === "object") return [];
  if (!Array.isArray(models) || models.length > LIMITS.modelChoices) throw new PipelineError("response");
  const choices: ModelChoice[] = [];
  const ids = new Set<string>();
  for (const item of models as Array<Record<string, unknown> | null>) {
    const methods = item?.supportedGenerationMethods;
    if (!Array.isArray(methods) || !methods.includes("generateContent")) continue;
    const id = safeLabel(typeof item?.name === "string" ? item.name.replace(/^models\//, "") : undefined);
    if (!id || ids.has(id)) continue;
    ids.add(id);
    const choice: ModelChoice = { id, name: safeLabel(item?.displayName) ?? id };
    const limit = item?.inputTokenLimit;
    if (Number.isSafeInteger(limit) && (limit as number) > 0 && (limit as number) <= LIMITS.contextTokens) choice.contextWindow = limit as number;
    choices.push(choice);
  }
  return choices;
}
