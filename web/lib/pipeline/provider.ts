import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { Complete, CompletionResult, CustomHttp, CustomHttpRequest, Message, ModelChoice, ModelConnection, ReasoningEffort, ToolCall, ToolSpec } from "./types";
import { isLoopbackAddress, isPublicAddress, parseCustomEndpoint, parseEndpoint } from "./endpoint";
import { checkAbort, LIMITS, PipelineError, safeError } from "./limits";
import { renderTemplate } from "./runner";
import {
  anthropicHeaders, anthropicPath, anthropicPayload, geminiGeneratePath, geminiHeaders, geminiModelsPath, geminiPayload,
  parseAnthropicModels, parseAnthropicResponse, parseGeminiModels, parseGeminiResponse, SignatureCache,
} from "./provider-native";
import type { NativeResult } from "./provider-native";
import { assertContext, isReasoningEffort, isReservedHeaderName, validateCompletion, validateCustomBlocks, validateModelConnection, validateModels, validateToolSpecs } from "./validation";
import { BRAVE_SEARCH_ENDPOINT, extractTitle, FETCH_DEFAULT_MAX_CHARS, FETCH_MAX_REDIRECTS, formatFetchedPage, formatSearchResults, htmlToText, parseBraveResults, parseSearxngResults, pickUrl, SEARCH_DEFAULT_COUNT, SEARCH_QUERY_CHARS } from "./web";

type Address = { address: string; family: number };
export type Resolver = (hostname: string) => Promise<Address[]>;

/** OpenRouter accepts xhigh and max; other providers and models may reject either, especially non-standard max. */
export function reasoningPayload(hostname: string, effort?: ReasoningEffort): object {
  return effort === undefined ? {} : hostname === "openrouter.ai" ? { reasoning: { effort } } : { reasoning_effort: effort };
}

/**
 * Classifies a provider error body into a fixed allowlisted slug instead of echoing the body.
 * Bodies are provider-controlled but treated as untrusted: only these slugs reach the UI.
 */
const PROVIDER_REASON_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/free-models-per-day|free[-_ ]?daily/i, "free-per-day"],
  [/free-models-per-minute|free[-_ ]?per[-_ ]?minute/i, "free-per-minute"],
  [/per[-_ ]?day|daily/i, "per-day"],
  [/per[-_ ]?minute/i, "per-minute"],
  [/insufficient|credit|balance/i, "insufficient-credits"],
  [/rate.?limit|too many requests|quota/i, "rate-limited"],
];

export function providerStatusDetail(status: number, body: string): string {
  let message = body;
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
    if (typeof parsed.error === "string") message = parsed.error;
    else if (parsed.error && typeof parsed.error === "object" && typeof (parsed.error as { message?: unknown }).message === "string") message = (parsed.error as { message: string }).message;
    else if (typeof parsed.message === "string") message = parsed.message;
  } catch { /* Plain-text bodies classify as-is. */ }
  for (const [pattern, slug] of PROVIDER_REASON_PATTERNS) {
    if (pattern.test(message) || pattern.test(body)) return `HTTP ${status} ${slug}`;
  }
  return `HTTP ${status}`;
}

export async function resolveEndpoint(
  url: URL,
  resolve: Resolver = (hostname) => lookup(hostname, { all: true, verbatim: true }),
): Promise<Address> {
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const deliberateLoopback = host === "localhost" || isLoopbackAddress(host);
  let addresses: Address[];
  try {
    const family = isIP(host);
    addresses = family ? [{ address: host, family }] : await resolve(host);
  } catch {
    throw new PipelineError("dns", host);
  }
  if (!addresses.length || addresses.some(({ address, family }) => isIP(address) !== family
    || (deliberateLoopback ? !isLoopbackAddress(address) : !isPublicAddress(address)))) {
    throw new PipelineError("address");
  }
  if (deliberateLoopback) {
    // Local servers commonly bind only 127.0.0.1, while "localhost" resolves to ::1 first.
    const ipv4 = addresses.find(({ address }) => isLoopbackAddress(address) && !address.includes(":"));
    if (ipv4) return ipv4;
  }
  return addresses[0];
}

/** Keys live only in request memory; never persisted or logged. */
function toWireMessage(message: Message): object {
  if (message.role === "tool") return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  if (message.role === "assistant" && message.toolCalls?.length) {
    return {
      role: "assistant",
      content: message.content === "" ? null : message.content,
      tool_calls: message.toolCalls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } })),
    };
  }
  return { role: message.role, content: message.content };
}

function toWireTools(tools: ToolSpec[]): object[] {
  return tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
}

function parseWireToolCalls(raw: unknown): ToolCall[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const round = randomUUID().slice(0, 8);
  return raw.map((entry, index) => {
    const call = (entry ?? {}) as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
    // Some OpenAI-compatible servers return arguments as an object instead of a JSON string.
    const args = call.function?.arguments;
    const argumentText = args !== null && typeof args === "object" ? JSON.stringify(args) : args;
    // Some local servers and gateways omit tool-call ids; give each call one so its result can be matched.
    const id = call.id === undefined || call.id === null || call.id === "" ? `call_${round}_${index}` : call.id;
    return { id, name: call.function?.name, arguments: argumentText } as ToolCall;
  });
}

/**
 * Shared JSON transport for the native adapters: DNS-pinned connection, no redirects, timeout,
 * cancellation, response size cap, identity encoding, and sanitized errors (bodies are only
 * classified into fixed slugs, never echoed). Credentials go in headers only.
 */
async function requestJson(params: {
  url: URL; path: string; method: "GET" | "POST"; headers: Record<string, string>; payload?: string;
  signal: AbortSignal; resolve?: Resolver; timeoutMs?: number;
}): Promise<unknown> {
  const { url, path, method, payload, signal } = params;
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const timeoutMs = Math.min(LIMITS.providerTimeoutMaxMs, Math.max(1, params.timeoutMs ?? LIMITS.providerTimeoutMs));
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  let rejectAbort: (() => void) | undefined;
  try {
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(new PipelineError(timedOut ? "timeout" : "cancelled"));
      controller.signal.addEventListener("abort", rejectAbort, { once: true });
    });
    const operation = async (): Promise<unknown> => {
      const pinned = await resolveEndpoint(url, params.resolve);
      checkAbort(controller.signal);
      return new Promise<unknown>((resolve, reject) => {
        const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
        const headers: Record<string, string> = {
          ...params.headers,
          Host: url.host, Accept: "application/json", "Accept-Encoding": "identity",
          ...(payload !== undefined ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) } : {}),
        };
        const request = transport({
          hostname: pinned.address, family: pinned.family,
          port: url.port || (url.protocol === "https:" ? 443 : 80),
          path, method, headers, agent: false,
          ...(url.protocol === "https:" && !isIP(hostname) ? { servername: hostname } : {}),
          signal: controller.signal, maxHeaderSize: 16_384,
        }, (response) => {
          // Native HTTP never follows redirects.
          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
            const status = response.statusCode ?? 0;
            const parts: Buffer[] = [];
            let read = 0;
            response.on("data", (chunk: Buffer) => { read += chunk.length; if (read <= 4096) parts.push(chunk); });
            response.on("aborted", () => reject(new PipelineError("provider", `HTTP ${status}`)));
            response.on("error", () => reject(new PipelineError("provider", `HTTP ${status}`)));
            response.on("end", () => reject(new PipelineError("provider", providerStatusDetail(status, Buffer.concat(parts).toString("utf8")))));
            return;
          }
          const declaredSize = Number(response.headers["content-length"]);
          if (declaredSize > LIMITS.providerBytes) { reject(new PipelineError("response", "oversized-response")); response.destroy(); return; }
          if (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity") {
            reject(new PipelineError("response", "unsupported-encoding")); response.destroy(); return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > LIMITS.providerBytes) { reject(new PipelineError("response", "oversized-response")); response.destroy(); }
            else chunks.push(chunk);
          });
          response.on("error", () => reject(new PipelineError("provider")));
          response.on("aborted", () => reject(new PipelineError("provider")));
          response.on("end", () => {
            try { checkAbort(controller.signal); resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
            catch (error) { reject(error instanceof PipelineError ? error : new PipelineError("response", "invalid-json")); }
          });
        });
        request.on("error", () => reject(new PipelineError("provider")));
        request.end(payload);
      });
    };
    const result = await Promise.race([operation(), aborted]);
    checkAbort(signal);
    return result;
  } catch (error) {
    if (signal.aborted) throw new PipelineError("cancelled");
    if (timedOut) throw new PipelineError("timeout");
    throw safeError(error);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    if (rejectAbort) controller.signal.removeEventListener("abort", rejectAbort);
  }
}

/** Parses a native reply and applies the same text, size and usage checks as the OpenAI adapter. */
function parseNative(parse: () => NativeResult): CompletionResult {
  try {
    const result = parse();
    if (!result.text.trim() && !result.toolCalls?.length) throw new PipelineError("response", "missing-text");
    if (result.text.length > LIMITS.textChars) throw new PipelineError("response", "oversized-text");
    const base = { text: result.text, ...(result.toolCalls ? { toolCalls: result.toolCalls } : {}) };
    let completion = validateCompletion(base);
    if (result.usage) {
      try { completion = validateCompletion({ ...base, usage: result.usage }); }
      catch { /* Usage is optional; bad metadata must not discard a valid completion. */ }
    }
    return completion;
  } catch (error) {
    throw error instanceof PipelineError && error.code === "response" && error.detail ? error : new PipelineError("response", "invalid-completion");
  }
}

/**
 * Gemini thought signatures, kept in server memory only and shared by every adapter instance so a
 * run whose adapter is rebuilt (for example with a custom timeout) can still send them back.
 */
const geminiSignatures = new SignatureCache();

export function createComplete(options: {
  resolve?: Resolver;
  timeoutMs?: number;
  allowLoopback?: boolean;
} = {}): Complete {
  const timeoutMs = Math.min(LIMITS.providerTimeoutMaxMs, Math.max(1, options.timeoutMs ?? LIMITS.providerTimeoutMs));
  return async (model, messages, maxOutputTokens, signal, effort, tools) => {
    checkAbort(signal);
    if (effort !== undefined && !isReasoningEffort(effort)) throw new PipelineError("request");
    validateModels([model]);
    if (tools !== undefined) validateToolSpecs(tools);
    const toolTokens = tools ? Math.ceil(JSON.stringify(toWireTools(tools)).length / 3) : 0;
    assertContext(model, messages, maxOutputTokens, { allowToolMessages: true, extraInputTokens: toolTokens });
    const url = parseEndpoint(model.baseUrl);
    const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    const allowLoopback = options.allowLoopback ?? (process.env.PIPELINE_ALLOW_LOOPBACK === "true");
    if ((hostname === "localhost" || isLoopbackAddress(hostname)) && !allowLoopback) {
      throw new PipelineError("loopback");
    }
    if (model.api === "anthropic" || model.api === "gemini") {
      const nativeTools = tools && tools.length ? tools : undefined;
      if (model.api === "anthropic") {
        const body = await requestJson({
          url, path: anthropicPath(url.pathname, "messages"), method: "POST", headers: anthropicHeaders(model.apiKey),
          payload: JSON.stringify(anthropicPayload(model.model, messages, maxOutputTokens, nativeTools)),
          signal, resolve: options.resolve, timeoutMs,
        });
        return parseNative(() => parseAnthropicResponse(body, !!nativeTools));
      }
      const payload = JSON.stringify(geminiPayload(messages, maxOutputTokens, nativeTools, geminiSignatures));
      const body = await requestJson({
        url, path: geminiGeneratePath(url.pathname, model.model), method: "POST", headers: geminiHeaders(model.apiKey),
        payload, signal, resolve: options.resolve, timeoutMs,
      });
      return parseNative(() => parseGeminiResponse(body, !!nativeTools, geminiSignatures, payload));
    }
    const path = url.pathname.replace(/\/+$/, "");
    const endpointPath = path.endsWith("/chat/completions") ? path : `${path}/chat/completions`;
    const payload = JSON.stringify({
      model: model.model, messages: messages.map(toWireMessage), [model.outputTokenField ?? "max_tokens"]: maxOutputTokens, stream: false,
      ...(tools ? { tools: toWireTools(tools), tool_choice: "auto" } : {}),
      ...reasoningPayload(hostname, effort),
    });
    const controller = new AbortController();
    let timedOut = false;
    const onAbort = () => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    let rejectAbort: (() => void) | undefined;
    try {
      const aborted = new Promise<never>((_, reject) => {
        rejectAbort = () => reject(new PipelineError(timedOut ? "timeout" : "cancelled"));
        controller.signal.addEventListener("abort", rejectAbort, { once: true });
      });
      const operation = async (): Promise<CompletionResult> => {
        const pinned = await resolveEndpoint(url, options.resolve);
        checkAbort(controller.signal);
        return new Promise<CompletionResult>((resolve, reject) => {
          const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
          const headers: Record<string, string> = {
            Host: url.host,
            "Content-Type": "application/json",
            Accept: "application/json",
            "Accept-Encoding": "identity",
            "Content-Length": String(Buffer.byteLength(payload)),
          };
          if (model.apiKey) headers.Authorization = `Bearer ${model.apiKey}`;
          // Connect to the validated IP, not the hostname: a second DNS lookup could rebind.
          // Preserve Host and TLS SNI/certificate validation for the original endpoint.
          const request = transport({
            hostname: pinned.address,
            family: pinned.family,
            port: url.port || (url.protocol === "https:" ? 443 : 80),
            path: endpointPath,
            method: "POST",
            headers,
            agent: false,
            ...(url.protocol === "https:" && !isIP(hostname) ? { servername: hostname } : {}),
            signal: controller.signal,
            maxHeaderSize: 16_384,
          }, (response) => {
            // Native HTTP never follows redirects, including redirects into local networks.
            if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
              const status = response.statusCode ?? 0;
              const parts: Buffer[] = [];
              let read = 0;
              response.on("data", (chunk: Buffer) => { read += chunk.length; if (read <= 4096) parts.push(chunk); });
              response.on("aborted", () => reject(new PipelineError("provider", `HTTP ${status}`)));
              response.on("error", () => reject(new PipelineError("provider", `HTTP ${status}`)));
              response.on("end", () => reject(new PipelineError("provider", providerStatusDetail(status, Buffer.concat(parts).toString("utf8")))));
              return;
            }
            const declaredSize = Number(response.headers["content-length"]);
            if (declaredSize > LIMITS.providerBytes) {
              reject(new PipelineError("response", "oversized-response"));
              response.destroy();
              return;
            }
            if (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity") {
              reject(new PipelineError("response", "unsupported-encoding"));
              response.destroy();
              return;
            }
            const chunks: Buffer[] = [];
            let size = 0;
            response.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > LIMITS.providerBytes) {
                reject(new PipelineError("response", "oversized-response"));
                response.destroy();
              } else {
                chunks.push(chunk);
              }
            });
            response.on("error", () => reject(new PipelineError("provider")));
            response.on("aborted", () => reject(new PipelineError("provider")));
            response.on("end", () => {
              try {
                checkAbort(controller.signal);
                let body: {
                  choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown; tool_calls?: unknown } }>;
                  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; cost?: unknown } | null;
                };
                try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
                catch { throw new PipelineError("response", "invalid-json"); }
                const message = body?.choices?.[0]?.message;
                if (body?.choices?.[0]?.finish_reason === "length" || body?.choices?.[0]?.finish_reason === "content_filter") {
                  throw new PipelineError("response", "incomplete-completion");
                }
                const toolCalls = tools ? parseWireToolCalls(message?.tool_calls) : undefined;
                // A reply that only requests tools may carry null or empty content.
                const text: unknown = toolCalls && (message?.content === null || message?.content === undefined) ? "" : message?.content;
                if (typeof text !== "string" || (!text.trim() && !toolCalls?.length)) throw new PipelineError("response", "missing-text");
                if (text.length > LIMITS.textChars) throw new PipelineError("response", "oversized-text");
                let completion = validateCompletion({ text, ...(toolCalls ? { toolCalls } : {}) });
                if (body?.usage !== undefined) {
                  const usage = {
                    input: body.usage?.prompt_tokens,
                    output: body.usage?.completion_tokens,
                    ...(body.usage?.cost === undefined ? {} : { cost: body.usage.cost }),
                  };
                  try { completion = validateCompletion({ text, ...(toolCalls ? { toolCalls } : {}), usage }); }
                  catch { /* Usage is optional; bad metadata must not discard a valid completion. */ }
                }
                resolve(completion);
              } catch (error) {
                reject(error instanceof PipelineError && error.code === "response"
                  ? error : new PipelineError("response", "invalid-completion"));
              }
            });
          });
          request.on("error", () => reject(new PipelineError("provider")));
          request.end(payload);
        });
      };
      const result = await Promise.race([operation(), aborted]);
      checkAbort(signal);
      return result;
    } catch (error) {
      if (signal.aborted) throw new PipelineError("cancelled");
      if (timedOut) throw new PipelineError("timeout");
      throw safeError(error);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (rejectAbort) controller.signal.removeEventListener("abort", rejectAbort);
    }
  };
}

/** Parses one page of an OpenAI-compatible GET /models reply. */
function parseOpenAIModels(raw: unknown): ModelChoice[] {
  const data = (raw as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length > LIMITS.modelChoices) throw new PipelineError("response");
  const choices: ModelChoice[] = [];
  const ids = new Set<string>();
  for (const item of data as Array<Record<string, unknown> | null>) {
    if (!item || typeof item.id !== "string" || !item.id.trim() || item.id.length > 256 || /[\x00-\x1f\x7f]/.test(item.id)) continue;
    const id = item.id.trim();
    if (ids.has(id)) continue;
    const name = typeof item.name === "string" && item.name.trim() && item.name.length <= 256 && !/[\x00-\x1f\x7f]/.test(item.name)
      ? item.name.trim() : id;
    ids.add(id);
    const choice: ModelChoice = { id, name };
    const limit = item.context_length;
    if (Number.isSafeInteger(limit) && (limit as number) > 0 && (limit as number) <= LIMITS.contextTokens) choice.contextWindow = limit as number;
    choices.push(choice);
  }
  return choices;
}

/** A pagination cursor from a provider reply: a short printable string, otherwise there is no further page. */
function pageCursor(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 2048 && /^[\x21-\x7e]+$/.test(value) ? value : undefined;
}

/** `has_more` + `last_id` (Anthropic, and OpenAI-compatible lists that paginate the same way). */
function afterIdCursor(raw: unknown): string | undefined {
  const body = raw as { has_more?: unknown; last_id?: unknown } | null;
  return body?.has_more === true ? pageCursor(body.last_id) : undefined;
}

function withQuery(path: string, name: string, value: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}${name}=${encodeURIComponent(value)}`;
}

/**
 * Discover model IDs with the route native to the connection's API (OpenAI-compatible when absent).
 * Pagination is followed for at most LIMITS.modelDiscoveryPages pages and LIMITS.modelChoices models
 * in total. Every page goes through the same guarded transport, and all pages share one timeout budget.
 */
export async function discoverModels(
  connection: ModelConnection,
  signal: AbortSignal,
  options: { resolve?: Resolver; timeoutMs?: number; allowLoopback?: boolean } = {},
): Promise<ModelChoice[]> {
  checkAbort(signal);
  validateModelConnection(connection);
  const url = parseEndpoint(connection.baseUrl);
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const allowLoopback = options.allowLoopback ?? (process.env.PIPELINE_ALLOW_LOOPBACK === "true");
  if ((hostname === "localhost" || isLoopbackAddress(hostname)) && !allowLoopback) throw new PipelineError("loopback");
  let firstPath: string;
  let headers: Record<string, string>;
  let parse: (raw: unknown) => ModelChoice[];
  let cursorParam: string;
  let cursorOf: (raw: unknown) => string | undefined;
  if (connection.api === "anthropic") {
    firstPath = `${anthropicPath(url.pathname, "models")}?limit=1000`;
    headers = anthropicHeaders(connection.apiKey);
    parse = parseAnthropicModels;
    cursorParam = "after_id";
    cursorOf = afterIdCursor;
  } else if (connection.api === "gemini") {
    firstPath = geminiModelsPath(url.pathname);
    headers = geminiHeaders(connection.apiKey);
    parse = parseGeminiModels;
    cursorParam = "pageToken";
    cursorOf = (raw) => pageCursor((raw as { nextPageToken?: unknown } | null)?.nextPageToken);
  } else {
    const basePath = url.pathname.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
    firstPath = basePath.endsWith("/models") ? basePath : `${basePath}/models`;
    headers = connection.apiKey ? { Authorization: `Bearer ${connection.apiKey}` } : {};
    parse = parseOpenAIModels;
    cursorParam = "after";
    cursorOf = afterIdCursor;
  }
  const timeoutMs = Math.min(LIMITS.providerTimeoutMaxMs, Math.max(1, options.timeoutMs ?? LIMITS.providerTimeoutMs));
  const deadline = Date.now() + timeoutMs;
  const choices: ModelChoice[] = [];
  const ids = new Set<string>();
  const seenCursors = new Set<string>();
  let path: string | undefined = firstPath;
  for (let page = 0; path && page < LIMITS.modelDiscoveryPages && choices.length < LIMITS.modelChoices; page += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new PipelineError("timeout");
    const body = await requestJson({ url, method: "GET", signal, resolve: options.resolve, timeoutMs: remaining, path, headers });
    let pageChoices: ModelChoice[];
    try { pageChoices = parse(body); }
    catch { throw new PipelineError("response"); }
    for (const choice of pageChoices) {
      if (choices.length >= LIMITS.modelChoices) break;
      if (ids.has(choice.id)) continue;
      ids.add(choice.id);
      choices.push(choice);
    }
    const cursor = cursorOf(body);
    // A repeated cursor ends discovery instead of looping.
    path = cursor && !seenCursors.has(cursor) ? withQuery(firstPath, cursorParam, cursor) : undefined;
    if (cursor) seenCursors.add(cursor);
  }
  return choices;
}

/** Discover a provider's model IDs via its OpenAI-compatible GET /models route. */
export async function discoverOpenAIModels(
  connection: ModelConnection,
  signal: AbortSignal,
  options: { resolve?: Resolver; timeoutMs?: number; allowLoopback?: boolean } = {},
): Promise<ModelChoice[]> {
  const { api: _ignored, ...openAi } = connection;
  void _ignored;
  return discoverModels(openAi, signal, options);
}

export const completeOpenAI: Complete = createComplete();

function customResponseText(body: unknown, responsePath?: string): string {
  let selected: unknown = body;
  if (responsePath !== undefined) {
    selected = body;
    for (const segment of responsePath.split(".")) {
      if (["__proto__", "prototype", "constructor"].includes(segment)
        || selected === null || typeof selected !== "object"
        || !Object.prototype.hasOwnProperty.call(selected, segment)) {
        throw new PipelineError("customResponse");
      }
      selected = (selected as Record<string, unknown>)[segment];
    }
    if (selected === undefined) throw new PipelineError("customResponse");
  } else if (body !== null && typeof body === "object" && !Array.isArray(body)
    && typeof (body as Record<string, unknown>).text === "string") {
    selected = (body as Record<string, unknown>).text;
  }
  const text = typeof selected === "string" ? selected : JSON.stringify(selected);
  if (typeof text !== "string" || text.length > LIMITS.textChars) throw new PipelineError("customResponse");
  return text;
}

type GuardedResponse = { status: number; headers: IncomingHttpHeaders; body: Buffer; truncated: boolean };

export interface GuardedRequestOptions {
  method: string;
  headers: Record<string, string>;
  body?: string;
  /** Response byte cap. Over the cap the request fails, or with truncate the body is cut at the cap. */
  maxBytes: number;
  truncate?: boolean;
  resolve?: Resolver;
  allowLoopback: boolean;
  signal: AbortSignal;
}

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

function isLoopbackUrl(url: URL): boolean {
  const host = hostOf(url);
  return host === "localhost" || isLoopbackAddress(host);
}

/**
 * The one guarded HTTP hop shared by HTTP API, Fetch page and Web search blocks. The URL must
 * already have passed parseEndpoint/parseCustomEndpoint. Loopback needs the explicit opt-in; the
 * hostname is resolved once and the connection is pinned to that vetted address. Redirects are
 * never followed: non-2xx responses come back with an empty body so callers can decide.
 */
export async function guardedRequest(url: URL, options: GuardedRequestOptions): Promise<GuardedResponse> {
  const hostname = hostOf(url);
  if (isLoopbackUrl(url) && !options.allowLoopback) throw new PipelineError("loopback");
  let pinned: Address;
  try { pinned = await resolveEndpoint(url, options.resolve); }
  catch (error) {
    if (error instanceof PipelineError && error.code === "dns") throw new PipelineError("customDns");
    throw error;
  }
  checkAbort(options.signal);
  return new Promise<GuardedResponse>((resolve, reject) => {
    const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
    const headers: Record<string, string> = { ...options.headers, Host: url.host, "Accept-Encoding": "identity" };
    if (options.body !== undefined) headers["Content-Length"] = String(Buffer.byteLength(options.body));
    const request = transport({
      hostname: pinned.address,
      family: pinned.family,
      port: url.port || (url.protocol === "https:" ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: options.method,
      headers,
      agent: false,
      ...(url.protocol === "https:" && !isIP(hostname) ? { servername: hostname } : {}),
      signal: options.signal,
      maxHeaderSize: 16_384,
    }, (response) => {
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        resolve({ status, headers: response.headers, body: Buffer.alloc(0), truncated: false });
        response.destroy();
        return;
      }
      const declaredSize = Number(response.headers["content-length"]);
      if ((declaredSize > options.maxBytes && !options.truncate)
        || (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")) {
        reject(new PipelineError("customResponse"));
        response.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      const finish = (truncated: boolean) => {
        if (done) return;
        done = true;
        try {
          checkAbort(options.signal);
          resolve({ status, headers: response.headers, body: Buffer.concat(chunks), truncated });
        } catch (error) { reject(error); }
      };
      response.on("data", (chunk: Buffer) => {
        if (done) return;
        if (size + chunk.length > options.maxBytes) {
          if (options.truncate) {
            chunks.push(chunk.subarray(0, options.maxBytes - size));
            size = options.maxBytes;
            finish(true);
          } else {
            done = true;
            reject(new PipelineError("customResponse"));
          }
          response.destroy();
        } else {
          size += chunk.length;
          chunks.push(chunk);
        }
      });
      response.on("error", () => { if (!done) reject(new PipelineError("customProvider")); });
      response.on("aborted", () => { if (!done) reject(new PipelineError("customProvider")); });
      response.on("end", () => finish(false));
    });
    request.on("error", () => reject(new PipelineError("customProvider")));
    request.end(options.body);
  });
}

/** Runs a custom block request under the caller's signal plus a timeout, mapping failures to fixed messages. */
async function withDeadline<T>(signal: AbortSignal, timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  let rejectAbort: (() => void) | undefined;
  try {
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(new PipelineError(timedOut ? "timeout" : "cancelled"));
      controller.signal.addEventListener("abort", rejectAbort, { once: true });
    });
    const result = await Promise.race([run(controller.signal), aborted]);
    checkAbort(signal);
    return result;
  } catch (error) {
    if (signal.aborted) throw new PipelineError("cancelled");
    if (timedOut) throw new PipelineError("customTimeout");
    throw safeError(error);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    if (rejectAbort) controller.signal.removeEventListener("abort", rejectAbort);
  }
}

function parseJsonBody(body: Buffer): unknown {
  try { return JSON.parse(body.toString("utf8")); }
  catch { throw new PipelineError("customResponse"); }
}

/** Fetch targets: fragments are dropped, then the same rules as custom API URLs apply. */
function parseFetchUrl(raw: string, base?: URL): URL {
  let url: URL;
  try { url = new URL(raw, base); } catch { throw new PipelineError(base ? "fetchRedirect" : "fetchUrl"); }
  url.hash = "";
  return parseCustomEndpoint(url.href);
}

/**
 * Validates one redirect Location against the page that sent it. The target must pass the same
 * rules as a configured URL (HTTPS, public literal addresses, no credentials); loopback targets are
 * allowed only when the original request was itself loopback, so a public page can never bounce
 * the server onto this machine. Every failure is the fixed fetchRedirect error.
 */
export function fetchRedirectTarget(location: unknown, from: URL, loopbackOrigin: boolean): URL {
  if (typeof location !== "string" || !location || location.length > 2048) throw new PipelineError("fetchRedirect");
  let next: URL;
  try { next = parseFetchUrl(location, from); } catch { throw new PipelineError("fetchRedirect"); }
  if (isLoopbackUrl(next) && !loopbackOrigin) throw new PipelineError("fetchRedirect");
  return next;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function decodeBody(body: Buffer, contentType: string): string {
  const charset = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType)?.[1];
  try { return new TextDecoder(charset ?? "utf-8").decode(body); }
  catch { return new TextDecoder("utf-8").decode(body); }
}

type CustomOptions = { resolve?: Resolver; allowLoopback: boolean; braveEndpoint?: string; loopbackFromData?: boolean };

async function runHttpAction(request: CustomHttpRequest, options: CustomOptions, signal: AbortSignal): Promise<string> {
  const { definition, input, value, variables } = request;
  if (definition.action.kind !== "http") throw new PipelineError("custom");
  const action = definition.action;
  const url = parseCustomEndpoint(action.url);
  let payload: string | undefined;
  if (action.bodyTemplate !== undefined) {
    // Inserted text is JSON-escaped, so quotes and newlines in model output stay inside their string and can never
    // add or change fields ({"query":"{{value}}"} with x","role":"admin stays one string).
    const rendered = renderTemplate(action.bodyTemplate, input, value, variables, (text) => JSON.stringify(text).slice(1, -1));
    try { payload = JSON.stringify(JSON.parse(rendered)); }
    catch { throw new PipelineError("customBody"); }
    if (Buffer.byteLength(payload) > LIMITS.providerBytes) throw new PipelineError("custom");
  }
  const headers: Record<string, string> = { Accept: "application/json", "Content-Type": "application/json" };
  // Configured headers are validation-allowlisted; re-check so a bypassed
  // definition can never replace transport or credential headers.
  for (const [name, headerValue] of Object.entries(action.headers ?? {})) {
    if (!isReservedHeaderName(name)) headers[name] = headerValue;
  }
  if (definition.apiKey) {
    const authHeader = action.authHeader ?? "Authorization";
    const defaultPrefix = authHeader.toLowerCase() === "authorization" ? "Bearer " : "";
    headers[authHeader] = `${action.authPrefix ?? defaultPrefix}${definition.apiKey}`;
  }
  const response = await guardedRequest(url, {
    method: action.method, headers, body: payload, maxBytes: LIMITS.providerBytes,
    resolve: options.resolve, allowLoopback: options.allowLoopback, signal,
  });
  if (response.status < 200 || response.status >= 300) throw new PipelineError("customProvider");
  return customResponseText(parseJsonBody(response.body), action.responsePath);
}

async function runFetchAction(request: CustomHttpRequest, options: CustomOptions, signal: AbortSignal): Promise<string> {
  const { definition, input, value, variables } = request;
  if (definition.action.kind !== "fetch") throw new PipelineError("custom");
  const maxChars = definition.action.maxChars ?? FETCH_DEFAULT_MAX_CHARS;
  const template = definition.action.urlTemplate ?? "{{value}}";
  const raw = pickUrl(renderTemplate(template, input, value, variables));
  if (!raw) throw new PipelineError("fetchUrl");
  let url = parseFetchUrl(raw);
  // PIPELINE_ALLOW_LOOPBACK exists for services the operator configured (a local SearXNG or model server). A URL
  // that comes from data (a model's fetch_page call, or a template filled from upstream output, which a fetched page
  // can steer) could otherwise probe every service on this machine, so only a literal URL in the block may be local.
  const allowLoopback = options.allowLoopback && (options.loopbackFromData || (!request.untrustedUrl && !/\{\{/.test(template)));
  if (isLoopbackUrl(url) && !allowLoopback) throw new PipelineError("loopback");
  // A public page may never bounce the server onto loopback, even when loopback is enabled.
  const loopbackOrigin = isLoopbackUrl(url);
  for (let hop = 0; ; hop++) {
    let response: GuardedResponse;
    try {
      // Each hop is resolved and pinned afresh by guardedRequest.
      response = await guardedRequest(url, {
        method: "GET",
        headers: { Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8", "User-Agent": "whittle-fetch/1" },
        maxBytes: LIMITS.providerBytes, truncate: true,
        resolve: options.resolve, allowLoopback, signal,
      });
    } catch (error) {
      // A redirect whose host resolves to a blocked address reports as a blocked redirect.
      if (hop > 0 && error instanceof PipelineError && (error.code === "address" || error.code === "loopback")) throw new PipelineError("fetchRedirect");
      throw error;
    }
    if (REDIRECT_STATUSES.has(response.status)) {
      if (hop >= FETCH_MAX_REDIRECTS) throw new PipelineError("fetchRedirect");
      url = fetchRedirectTarget(response.headers.location, url, loopbackOrigin);
      continue;
    }
    if (response.status < 200 || response.status >= 300) throw new PipelineError("webProvider", `HTTP ${response.status}`);
    const contentType = String(response.headers["content-type"] ?? "").toLowerCase();
    const mediaType = contentType.split(";", 1)[0].trim();
    const decoded = decodeBody(response.body, contentType);
    let title = "";
    let text: string;
    if (mediaType === "text/html" || mediaType === "application/xhtml+xml") {
      title = extractTitle(decoded);
      text = htmlToText(decoded, url.href);
    } else if (mediaType === "text/plain") {
      text = decoded.trim();
    } else if (mediaType === "application/json" || /^application\/[\w.+-]+\+json$/.test(mediaType)) {
      try { text = response.truncated ? decoded : JSON.stringify(JSON.parse(decoded), null, 2); }
      catch { text = decoded; }
    } else {
      throw new PipelineError("fetchType");
    }
    if (response.truncated) text += "\n\n[Download stopped at the size limit; the page continues.]";
    return formatFetchedPage(title, url.href, text, maxChars);
  }
}

async function runSearchAction(request: CustomHttpRequest, options: CustomOptions, signal: AbortSignal): Promise<string> {
  const { definition, input, value, variables } = request;
  if (definition.action.kind !== "search") throw new PipelineError("custom");
  const action = definition.action;
  const query = renderTemplate(action.queryTemplate ?? "{{value}}", input, value, variables)
    .replace(/\s+/g, " ").trim().slice(0, SEARCH_QUERY_CHARS).trim();
  if (!query) throw new PipelineError("searchQuery");
  const count = action.count ?? SEARCH_DEFAULT_COUNT;
  const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "whittle-search/1" };
  let url: URL;
  if (action.provider === "brave") {
    if (!definition.apiKey) throw new PipelineError("searchKey");
    url = parseCustomEndpoint(options.braveEndpoint ?? BRAVE_SEARCH_ENDPOINT);
    url.searchParams.set("q", query);
    url.searchParams.set("count", String(count));
    headers["X-Subscription-Token"] = definition.apiKey;
  } else {
    const base = parseEndpoint(action.baseUrl ?? "");
    url = new URL(`${base.origin}${base.pathname.replace(/\/+$/, "")}/search`);
    url.searchParams.set("q", query);
    url.searchParams.set("format", "json");
  }
  let response: GuardedResponse;
  try {
    response = await guardedRequest(url, {
      method: "GET", headers, maxBytes: LIMITS.providerBytes,
      resolve: options.resolve, allowLoopback: options.allowLoopback, signal,
    });
  } catch (error) {
    if (error instanceof PipelineError && error.code === "customResponse") throw new PipelineError("webResponse");
    throw error;
  }
  if (response.status < 200 || response.status >= 300) throw new PipelineError("webProvider", `HTTP ${response.status}`);
  let body: unknown;
  try { body = parseJsonBody(response.body); } catch { throw new PipelineError("webResponse"); }
  const found = action.provider === "brave" ? parseBraveResults(body) : parseSearxngResults(body);
  return formatSearchResults(query, found, count);
}

/** Executes HTTP API, Fetch page and Web search custom blocks through the shared guarded transport. */
export function createCustomHttp(options: {
  resolve?: Resolver;
  timeoutMs?: number;
  allowLoopback?: boolean;
  /** Test hook: replaces the Brave Search API URL (still guarded like any other endpoint). */
  braveEndpoint?: string;
  /** Test hook only: lets data-derived Fetch page URLs reach loopback fixture servers. Never set in the app. */
  loopbackFromData?: boolean;
} = {}): CustomHttp {
  const timeoutMs = Math.min(LIMITS.providerTimeoutMaxMs, Math.max(1, options.timeoutMs ?? LIMITS.providerTimeoutMs));
  return async (request: CustomHttpRequest) => {
    const { definition, signal } = request;
    checkAbort(signal);
    validateCustomBlocks([definition]);
    const resolved: CustomOptions = {
      resolve: options.resolve,
      allowLoopback: options.allowLoopback ?? (process.env.PIPELINE_ALLOW_LOOPBACK === "true"),
      braveEndpoint: options.braveEndpoint,
      ...(options.loopbackFromData ? { loopbackFromData: true } : {}),
    };
    const kind = definition.action.kind;
    const run = kind === "http" ? runHttpAction : kind === "fetch" ? runFetchAction : kind === "search" ? runSearchAction : undefined;
    if (!run) throw new PipelineError("custom");
    if (kind === "http") {
      // Configuration errors surface before any timer starts, as before.
      const url = parseCustomEndpoint((definition.action as { url: string }).url);
      if (isLoopbackUrl(url) && !resolved.allowLoopback) throw new PipelineError("loopback");
    }
    return withDeadline(signal, timeoutMs, (inner) => run(request, resolved, inner));
  };
}

export const executeCustomHttp: CustomHttp = createCustomHttp();
