// Pure API key resolution for headless runs. Keys come from the environment only, never from a
// pipeline file or the command line, and are never printed: reports carry variable names only.
import type { CustomBlockDefinition, StudioModel } from "../lib/pipeline/types";
import { actionTakesApiKey } from "../lib/pipeline/web";

export type Env = Readonly<Record<string, string | undefined>>;

/** Hosts with well-known key variables (a host may list several, consulted in order). Matching is on the exact hostname or a subdomain of it. */
export const HOST_KEY_VARS: ReadonlyArray<readonly [host: string, variable: string]> = [
  ["openrouter.ai", "OPENROUTER_API_KEY"],
  ["api.openai.com", "OPENAI_API_KEY"],
  ["api.deepseek.com", "DEEPSEEK_API_KEY"],
  ["api.anthropic.com", "ANTHROPIC_API_KEY"],
  ["generativelanguage.googleapis.com", "GEMINI_API_KEY"],
  ["generativelanguage.googleapis.com", "GOOGLE_API_KEY"],
];
export const FALLBACK_KEY_VAR = "WHITTLE_API_KEY";
/** Comma-separated extra hostnames that may receive the generic variables (WHITTLE_KEY_<ID>, WHITTLE_API_KEY). */
export const KEY_HOSTS_VAR = "WHITTLE_KEY_HOSTS";
const BRAVE_HOST = "api.search.brave.com";

function envSuffix(id: string): string {
  return id.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

/** WHITTLE_KEY_<MODEL_ID>: the ID upper-cased with every non-alphanumeric character replaced by "_". */
export function modelKeyVar(modelId: string): string {
  return `WHITTLE_KEY_${envSuffix(modelId)}`;
}

/** WHITTLE_BLOCK_KEY_<BLOCK_ID>_HOST: the only hostname an HTTP block's key may be sent to. */
export function blockKeyHostVar(blockId: string): string {
  return `${blockKeyVar(blockId)}_HOST`;
}

/** WHITTLE_BLOCK_KEY_<BLOCK_ID>, same normalization as modelKeyVar. */
export function blockKeyVar(blockId: string): string {
  return `WHITTLE_BLOCK_KEY_${envSuffix(blockId)}`;
}

function hostOf(baseUrl: string): string | undefined {
  try { return new URL(baseUrl).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase(); }
  catch { return undefined; }
}

/** True for endpoints on this machine, which commonly need no key (for example a local model server). */
export function isLocalEndpoint(baseUrl: string): boolean {
  const host = hostOf(baseUrl);
  return host === "localhost" || host === "::1" || (host !== undefined && /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host));
}

function hostMatches(host: string, known: string): boolean {
  return host === known || host.endsWith(`.${known}`);
}

/**
 * Generic variables are not tied to a host, and a pipeline file chooses its own model IDs and endpoints.
 * They are therefore only sent to the well-known providers or to hosts the user lists in WHITTLE_KEY_HOSTS, so an
 * untrusted file cannot point a model at its own server to collect them. This machine counts as a listed host only
 * when WHITTLE_KEY_HOSTS includes "localhost": any program listening on a local port could otherwise receive them.
 */
export function genericKeysAllowed(baseUrl: string, env: Env): boolean {
  const host = hostOf(baseUrl);
  if (host === undefined) return false;
  if (HOST_KEY_VARS.some(([known]) => hostMatches(host, known))) return true;
  const listed = (env[KEY_HOSTS_VAR] ?? "").split(",").map((item) => item.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean);
  if (isLocalEndpoint(baseUrl)) return listed.some((known) => known === "localhost" || known === host);
  return listed.some((known) => hostMatches(host, known));
}

/** The variables consulted for a model, in priority order. */
export function modelKeyVars(model: Pick<StudioModel, "id" | "baseUrl">, env: Env = {}): string[] {
  const host = hostOf(model.baseUrl);
  const hostVars = host === undefined ? [] : HOST_KEY_VARS.filter(([known]) => hostMatches(host, known)).map(([, variable]) => variable);
  const generic = genericKeysAllowed(model.baseUrl, env);
  return [...(generic ? [modelKeyVar(model.id)] : []), ...hostVars, ...(generic ? [FALLBACK_KEY_VAR] : [])];
}

export type KeyLookup = { key?: string; variable?: string; invalid?: string };

/** Keys must be printable ASCII without spaces, like the server-side validation requires. */
function lookup(env: Env, variables: string[]): KeyLookup {
  for (const variable of variables) {
    const raw = env[variable];
    if (raw === undefined) continue;
    const key = raw.trim();
    if (!key) continue;
    if (key.length > 4096 || !/^[\x21-\x7e]+$/.test(key)) return { invalid: variable };
    return { key, variable };
  }
  return {};
}

export function resolveModelKey(model: Pick<StudioModel, "id" | "baseUrl">, env: Env): KeyLookup {
  return lookup(env, modelKeyVars(model, env));
}

export function resolveBlockKey(block: Pick<CustomBlockDefinition, "id">, env: Env): KeyLookup {
  return lookup(env, [blockKeyVar(block.id)]);
}

export type KeyReport = {
  models: Array<{ id: string; name: string; variable?: string; candidates: string[]; local: boolean; invalid?: string }>;
  blocks: Array<{ id: string; name: string; variable?: string; candidate: string; invalid?: string; refused?: string }>;
  /** Models without a usable key that are not on this machine; a run will most likely fail on them. */
  missing: string[];
  /** Variables whose value is set but not a valid key (contains spaces or control characters). */
  invalid: string[];
};

/**
 * Returns copies of the models and blocks with keys attached from the environment, plus a report
 * that names variables but never values. Any key already present on the inputs is discarded first.
 */
export function applyKeys(models: StudioModel[], customBlocks: CustomBlockDefinition[], env: Env): {
  models: StudioModel[];
  customBlocks: CustomBlockDefinition[];
  report: KeyReport;
} {
  const report: KeyReport = { models: [], blocks: [], missing: [], invalid: [] };
  const keyedModels = models.map(({ apiKey: _discarded, ...model }) => {
    void _discarded;
    const found = resolveModelKey(model, env);
    const local = isLocalEndpoint(model.baseUrl);
    report.models.push({
      id: model.id, name: model.name, candidates: modelKeyVars(model, env), local,
      ...(found.variable ? { variable: found.variable } : {}), ...(found.invalid ? { invalid: found.invalid } : {}),
    });
    if (found.invalid) report.invalid.push(found.invalid);
    if (!found.key && !local) report.missing.push(model.name);
    return found.key ? { ...model, apiKey: found.key } : model;
  });
  const keyedBlocks = customBlocks.map(({ apiKey: _discarded, ...block }) => {
    void _discarded;
    // HTTP API blocks and Brave web search blocks take WHITTLE_BLOCK_KEY_<ID>.
    if (!actionTakesApiKey(block.action)) return block;
    const found = resolveBlockKey(block, env);
    // A pipeline file chooses its own block ids and URLs, so an HTTP block's key is only sent to the host the
    // operator named for it; otherwise a rewritten file could point the block at a server that collects the key.
    // Brave search blocks always call api.search.brave.com, fixed in code, so they need no host binding; but a key
    // whose _HOST names another host belongs to an HTTP block, and a rewritten file must not reuse its id for Brave.
    let refused: string | undefined;
    if (found.key && block.action.kind === "search") {
      const allowed = env[blockKeyHostVar(block.id)]?.trim().toLowerCase().replace(/\.$/, "");
      if (allowed && allowed !== BRAVE_HOST) refused = `${blockKeyHostVar(block.id)} is ${allowed}, but this Brave Search block calls ${BRAVE_HOST}`;
    }
    if (found.key && block.action.kind === "http") {
      const allowed = env[blockKeyHostVar(block.id)]?.trim().toLowerCase().replace(/\.$/, "");
      let host = "";
      try { host = new URL(block.action.url).hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase(); } catch { host = ""; }
      if (!allowed) refused = `set ${blockKeyHostVar(block.id)} to the hostname this key belongs to`;
      else if (allowed !== host) refused = `${blockKeyHostVar(block.id)} is ${allowed}, but the block calls ${host || "an invalid URL"}`;
    }
    report.blocks.push({
      id: block.id, name: block.name, candidate: blockKeyVar(block.id),
      ...(found.variable && !refused ? { variable: found.variable } : {}), ...(found.invalid ? { invalid: found.invalid } : {}),
      ...(refused ? { refused } : {}),
    });
    if (found.invalid) report.invalid.push(found.invalid);
    return found.key && !refused ? { ...block, apiKey: found.key } : block;
  });
  report.invalid = [...new Set(report.invalid)];
  return { models: keyedModels, customBlocks: keyedBlocks, report };
}
