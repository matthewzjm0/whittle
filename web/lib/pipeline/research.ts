/**
 * Built-in model tools: node normalization (an Agent block is a Model block with file tools),
 * per-node tool resolution, the web research tool specs, and the web research run setting.
 * Browser-safe: no Node APIs. The web tools execute through the injected CustomHttp (the same
 * guarded transport as Web search and Fetch page blocks), so this module never touches the network.
 */
import type { CustomBlockDefinition, CustomHttp, PipelineGraph, PipelineNode, ToolCall, ToolSpec } from "./types";
import { PipelineError, safeError } from "./limits";
import { SEARCH_DEFAULT_COUNT, SEARCH_MAX_COUNT } from "./web";

/** Search service used by the web_search tool. Configured once per run, never per block. */
export type WebResearchConfig = {
  provider: "searxng" | "brave";
  /** SearXNG base URL; required for SearXNG, ignored for Brave. */
  baseUrl?: string;
  /** Brave Search API key: memory-only, never persisted, hashed, logged or exported. */
  apiKey?: string;
};

export type NodeTools = { web: boolean; files: boolean };

/** Characters of page text a fetch_page call returns to the model. */
export const FETCH_TOOL_MAX_CHARS = 8_000;

export const WEB_TOOL_SPECS: ToolSpec[] = [
  {
    name: "web_search",
    description: "Search the web. Returns a numbered list of results with title, URL and snippet.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query (at most 400 characters)." },
        count: { type: "integer", minimum: 1, maximum: SEARCH_MAX_COUNT, description: `Number of results (default ${SEARCH_DEFAULT_COUNT}).` },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "fetch_page",
    description: `Download one public web page (HTTPS) and return its title, final URL and readable text (at most ${FETCH_TOOL_MAX_CHARS} characters).`,
    parameters: {
      type: "object",
      properties: { url: { type: "string", description: "Absolute https:// URL of the page." } },
      required: ["url"],
      additionalProperties: false,
    },
  },
];

export const WEB_TOOL_NAMES = new Set(WEB_TOOL_SPECS.map((spec) => spec.name));

/**
 * The single execution shape for model blocks: an Agent node becomes a Model node with file tools
 * on (and its own maxSteps). Everything else is returned unchanged. Idempotent.
 */
export function normalizeNode(node: PipelineNode): PipelineNode {
  if (node.type !== "agent") return node;
  return { ...node, type: "model", tools: { ...node.tools, files: true } };
}

export function normalizeGraph(graph: PipelineGraph): PipelineGraph {
  return graph.nodes.some((node) => node.type === "agent") ? { ...graph, nodes: graph.nodes.map(normalizeNode) } : graph;
}

/**
 * Tools a (normalized) node runs with. Files are opt-in (Agent blocks always have them). Web is on by default for
 * single Model blocks when the run has a search provider, unless the node sets `tools.web: false`; for a block with
 * file tools it is off unless the node sets `tools.web: true`, because a fetched page could otherwise tell the model
 * to read workspace files and send them out in a later fetch. Orchestrator, Worker and Assembler blocks never use tools.
 */
export function nodeTools(node: PipelineNode, webConfigured: boolean): NodeTools {
  const normalized = normalizeNode(node);
  if (normalized.type !== "model" || (normalized.modelMode !== undefined && normalized.modelMode !== "single")) return { web: false, files: false };
  const files = normalized.tools?.files === true;
  return { web: webConfigured && webWanted(normalized.tools, files), files };
}

/** Whether a block asks for web research, before checking that a provider is configured. */
export function webWanted(tools: PipelineNode["tools"], files: boolean): boolean {
  return tools?.web === true || (tools?.web !== false && !files);
}

/** Reads the server-side default (server mode, CLI and MCP). Keys come only from the environment. */
export function webResearchFromEnv(env: Record<string, string | undefined>): WebResearchConfig | undefined {
  const provider = env.WHITTLE_SEARCH_PROVIDER?.trim().toLowerCase();
  if (provider === "searxng") {
    const baseUrl = env.WHITTLE_SEARXNG_URL?.trim();
    return baseUrl ? { provider, baseUrl } : undefined;
  }
  if (provider === "brave") {
    const apiKey = env.WHITTLE_BRAVE_KEY?.trim();
    return apiKey ? { provider, apiKey } : undefined;
  }
  return undefined;
}

function parseArgs(call: ToolCall): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(call.arguments || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Executes web_search / fetch_page through the given CustomHttp. Failures are returned to the
 * model as "Error: ..." text with the fixed, keyless error message; only cancellation throws.
 */
export async function executeWebTool(call: ToolCall, config: WebResearchConfig, customHttp: CustomHttp, signal: AbortSignal): Promise<string> {
  const args = parseArgs(call);
  if (!args) return "Error: tool arguments must be a JSON object.";
  let definition: CustomBlockDefinition;
  let value: string;
  if (call.name === "web_search") {
    if (typeof args.query !== "string" || !args.query.trim()) return "Error: query must be a non-empty string.";
    const count = args.count === undefined ? SEARCH_DEFAULT_COUNT : args.count;
    if (!Number.isSafeInteger(count) || (count as number) < 1 || (count as number) > SEARCH_MAX_COUNT) return `Error: count must be a whole number from 1 to ${SEARCH_MAX_COUNT}.`;
    value = args.query.slice(0, 4000);
    definition = {
      id: "web-research-search", name: "Web search",
      action: { kind: "search", provider: config.provider, count: count as number, ...(config.provider === "searxng" ? { baseUrl: config.baseUrl ?? "" } : {}) },
      ...(config.provider === "brave" && config.apiKey ? { apiKey: config.apiKey } : {}),
    };
  } else if (call.name === "fetch_page") {
    if (typeof args.url !== "string" || !/^https?:\/\/\S+$/i.test(args.url.trim()) || args.url.length > 2048) return "Error: url must be an absolute http(s) URL.";
    value = args.url.trim();
    definition = { id: "web-research-fetch", name: "Fetch page", action: { kind: "fetch", maxChars: FETCH_TOOL_MAX_CHARS } };
  } else {
    return `Error: unknown tool "${call.name.slice(0, 64)}".`;
  }
  try {
    return await customHttp({ definition, input: "", value, variables: new Map(), signal, ...(call.name === "fetch_page" ? { untrustedUrl: true } : {}) });
  } catch (error) {
    const safe = safeError(error);
    if (safe.code === "cancelled" || signal.aborted) throw new PipelineError("cancelled");
    return `Error: ${safe.message}`;
  }
}
