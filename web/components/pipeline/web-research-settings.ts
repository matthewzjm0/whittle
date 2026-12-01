// Workspace setting for the built-in web research tools (web_search / fetch_page on Model blocks).
// Saved with the workspace WITHOUT the Brave key: like custom-block keys, the key lives in page
// memory only and must be re-entered after a reload. Sent once per run request as `webResearch`.
import { parseEndpoint } from "../../lib/pipeline/endpoint";
import type { PipelineNode } from "../../lib/pipeline/types";

export type WebResearchProvider = "none" | "searxng" | "brave";

export type WebResearchSetting = {
  provider: WebResearchProvider;
  /** SearXNG address, e.g. http://localhost:8888 (loopback needs PIPELINE_ALLOW_LOOPBACK=true). */
  baseUrl: string;
  /** Brave Search API key: memory-only, stripped by serializeState and restoreWebResearch. */
  apiKey?: string;
};

/** Request field shape (see PipelineRequest.webResearch). `none` means "off", even if the server has a default. */
export type WebResearchRequest = { provider: "searxng" | "brave" | "none"; baseUrl?: string; apiKey?: string };

export function defaultWebResearch(): WebResearchSetting {
  return { provider: "none", baseUrl: "" };
}

/**
 * Restores a saved setting. Missing or malformed means no choice was made (the server default applies); an explicit
 * "none" is kept, because it turns web research off even when the server has a default. Never restores a key.
 */
export function restoreWebResearch(value: unknown): WebResearchSetting | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { provider, baseUrl } = value as Record<string, unknown>;
  if (provider === "none") return defaultWebResearch();
  if (provider !== "searxng" && provider !== "brave") return undefined;
  return { provider, baseUrl: typeof baseUrl === "string" && baseUrl.length <= 2048 ? baseUrl : "" };
}

/** The setting as saved with the workspace: no key. */
export function serializeWebResearch(setting: WebResearchSetting): Omit<WebResearchSetting, "apiKey"> {
  return { provider: setting.provider, baseUrl: setting.baseUrl };
}

/** A user-facing problem with the setting, or undefined when it can be sent. */
export function webResearchProblem(setting: WebResearchSetting): string | undefined {
  if (setting.provider === "searxng") {
    if (!setting.baseUrl.trim()) return "Enter the SearXNG address, for example http://localhost:8888.";
    try { parseEndpoint(setting.baseUrl.trim()); } catch { return "The SearXNG address must be an https:// URL on a public host, or http://localhost on a trusted local server."; }
  }
  if (setting.provider === "brave" && !setting.apiKey?.trim()) return "Enter a Brave Search API key (it is kept in this page only and must be re-entered after a reload).";
  if (setting.apiKey !== undefined && setting.apiKey !== "" && !/^[\x21-\x7e]{1,4096}$/.test(setting.apiKey)) return "The API key contains spaces or unsupported characters.";
  return undefined;
}

/**
 * The `webResearch` request field, or undefined when no provider is chosen or the setting is
 * incomplete (web tools then stay off unless the server has its own default).
 */
export function webResearchRequest(setting: WebResearchSetting | undefined): WebResearchRequest | undefined {
  if (!setting) return undefined;
  if (setting.provider === "none") return { provider: "none" };
  if (webResearchProblem(setting)) return undefined;
  return setting.provider === "searxng"
    ? { provider: "searxng", baseUrl: setting.baseUrl.trim() }
    : { provider: "brave", apiKey: setting.apiKey!.trim() };
}

/** Patch that sets one tool flag, dropping `tools` entirely when it is back to the defaults. */
export function toolsPatch(node: PipelineNode, key: "web" | "files", enabled: boolean): Partial<PipelineNode> {
  const next = { ...node.tools };
  // Web defaults to on, files to off: store only deviations from the default.
  if (key === "web") { if (enabled) delete next.web; else next.web = false; }
  else if (enabled) next.files = true; else delete next.files;
  return { tools: Object.keys(next).length ? next : undefined };
}
