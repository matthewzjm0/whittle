// Pure API key resolution for headless runs. Keys come from the environment only, never from a
// pipeline file or the command line, and are never printed: reports carry variable names only.
import type { CustomBlockDefinition, StudioModel } from "../lib/pipeline/types";

export type Env = Readonly<Record<string, string | undefined>>;

/** Hosts with a well-known key variable. Matching is on the exact hostname or a subdomain of it. */
export const HOST_KEY_VARS: ReadonlyArray<readonly [host: string, variable: string]> = [
  ["openrouter.ai", "OPENROUTER_API_KEY"],
  ["api.openai.com", "OPENAI_API_KEY"],
  ["api.deepseek.com", "DEEPSEEK_API_KEY"],
];
export const FALLBACK_KEY_VAR = "WHITTLE_API_KEY";

function envSuffix(id: string): string {
  return id.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

/** WHITTLE_KEY_<MODEL_ID>: the ID upper-cased with every non-alphanumeric character replaced by "_". */
export function modelKeyVar(modelId: string): string {
  return `WHITTLE_KEY_${envSuffix(modelId)}`;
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

/** The variables consulted for a model, in priority order. */
export function modelKeyVars(model: Pick<StudioModel, "id" | "baseUrl">): string[] {
  const host = hostOf(model.baseUrl);
  const hostVar = host === undefined ? undefined
    : HOST_KEY_VARS.find(([known]) => host === known || host.endsWith(`.${known}`))?.[1];
  return [modelKeyVar(model.id), ...(hostVar ? [hostVar] : []), FALLBACK_KEY_VAR];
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
  return lookup(env, modelKeyVars(model));
}

export function resolveBlockKey(block: Pick<CustomBlockDefinition, "id">, env: Env): KeyLookup {
  return lookup(env, [blockKeyVar(block.id)]);
}

export type KeyReport = {
  models: Array<{ id: string; name: string; variable?: string; candidates: string[]; local: boolean; invalid?: string }>;
  blocks: Array<{ id: string; name: string; variable?: string; candidate: string; invalid?: string }>;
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
      id: model.id, name: model.name, candidates: modelKeyVars(model), local,
      ...(found.variable ? { variable: found.variable } : {}), ...(found.invalid ? { invalid: found.invalid } : {}),
    });
    if (found.invalid) report.invalid.push(found.invalid);
    if (!found.key && !local) report.missing.push(model.name);
    return found.key ? { ...model, apiKey: found.key } : model;
  });
  const keyedBlocks = customBlocks.map(({ apiKey: _discarded, ...block }) => {
    void _discarded;
    if (block.action.kind !== "http") return block;
    const found = resolveBlockKey(block, env);
    report.blocks.push({
      id: block.id, name: block.name, candidate: blockKeyVar(block.id),
      ...(found.variable ? { variable: found.variable } : {}), ...(found.invalid ? { invalid: found.invalid } : {}),
    });
    if (found.invalid) report.invalid.push(found.invalid);
    return found.key ? { ...block, apiKey: found.key } : block;
  });
  report.invalid = [...new Set(report.invalid)];
  return { models: keyedModels, customBlocks: keyedBlocks, report };
}
