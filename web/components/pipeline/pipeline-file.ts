import { FETCH_DEFAULT_MAX_CHARS, LIMITS, SEARCH_DEFAULT_COUNT } from "../../lib/pipeline";
import { validateCustomBlocks, validateModels } from "../../lib/pipeline/validation";
import type { CustomBlockDefinition, PipelineEdge, PipelineGraph, PipelineNode, StudioModel } from "../../lib/pipeline";
import { checkSecrets } from "./file-export/safety";
import { FileExportError } from "./file-export/model";
import { isValidSavedGraph, PIPELINE_TEXT_LIMITS } from "./studio-state";
import { findShareCode, PipelinePackError, unpackPipeline } from "./pipeline-pack";
import type { SavedPipeline } from "./studio-state";
import { hasBrand, markBrand } from "../../lib/pipeline/brand";

/**
 * Portable single-pipeline file. It carries the graph plus the model and custom block
 * definitions it references, so it can be imported into another workspace or run headless.
 * API keys are never written; imported models arrive without keys.
 */
export const PIPELINE_FILE_FORMAT = "whittle.pipeline";
export const PIPELINE_FILE_VERSION = 1;
export const PIPELINE_FILE_MAX_CHARS = 2 * 1024 * 1024;

type PublicModel = Omit<StudioModel, "apiKey">;
type PublicCustomBlock = Omit<CustomBlockDefinition, "apiKey">;

export type PipelineFile = {
  format: typeof PIPELINE_FILE_FORMAT;
  version: typeof PIPELINE_FILE_VERSION;
  pipeline: { name: string; input: string; graph: PipelineGraph; description?: string; exampleInput?: string };
  models: PublicModel[];
  customBlocks: PublicCustomBlock[];
};

const PIPELINE_FILE_ERROR = Symbol.for("whittle.PipelineFileError");
export class PipelineFileError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean { return hasBrand(value, PIPELINE_FILE_ERROR); }
  constructor(message?: string) { super(message); this.name = "PipelineFileError"; markBrand(this, PIPELINE_FILE_ERROR); }
}

const NODE_KEYS: ReadonlyArray<keyof PipelineNode> = [
  "id", "type", "x", "y", "label", "modelId", "modelMode", "effort", "workerModelIds", "leaderAuto", "leaderPool",
  "workerAuto", "workerPool", "validatorModelId", "maxWorkers", "customBlockId", "prompt", "condition", "checkOperator",
  "checkRetries", "value", "variable", "outputVariables", "readVariables", "maxSteps", "tools",
];

function nodeModelIds(node: PipelineNode): string[] {
  return [node.modelId, node.validatorModelId, ...(node.workerModelIds ?? []), ...(node.leaderPool ?? []), ...(node.workerPool ?? [])]
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

function publicModel({ id, name, model, baseUrl, contextWindow, api, outputTokenField, inputCostPerMillion, outputCostPerMillion }: StudioModel): PublicModel {
  return {
    id, name, model, baseUrl, contextWindow,
    ...(api && api !== "openai" ? { api } : {}),
    ...(outputTokenField ? { outputTokenField } : {}),
    ...(inputCostPerMillion !== undefined ? { inputCostPerMillion } : {}),
    ...(outputCostPerMillion !== undefined ? { outputCostPerMillion } : {}),
  };
}

function publicBlock({ id, name, action }: CustomBlockDefinition): PublicCustomBlock {
  return { id, name, action };
}

/** Serializes one pipeline with only the models and custom blocks it uses. Blocks export if it looks like it holds a credential. */
export function createPipelineFile(
  pipeline: { name: string; input: string; graph: PipelineGraph; description?: string; exampleInput?: string },
  models: StudioModel[],
  customBlocks: CustomBlockDefinition[],
  secrets: readonly string[] = [],
): string {
  const blockIds = new Set(pipeline.graph.nodes.flatMap((node) => node.type === "custom" && node.customBlockId ? [node.customBlockId] : []));
  const blocks = customBlocks.filter((block) => blockIds.has(block.id));
  const modelIds = new Set([
    ...pipeline.graph.nodes.flatMap(nodeModelIds),
    ...blocks.flatMap((block) => block.action.kind === "model" ? [block.action.modelId] : []),
  ]);
  const file: PipelineFile = {
    format: PIPELINE_FILE_FORMAT,
    version: PIPELINE_FILE_VERSION,
    pipeline: {
      name: pipeline.name.trim() || "Untitled pipeline", input: pipeline.input, graph: pipeline.graph,
      ...(pipeline.description?.trim() ? { description: pipeline.description.trim().slice(0, PIPELINE_TEXT_LIMITS.description) } : {}),
      ...(pipeline.exampleInput?.trim() ? { exampleInput: pipeline.exampleInput.trim().slice(0, PIPELINE_TEXT_LIMITS.exampleInput) } : {}),
    },
    models: models.filter((model) => modelIds.has(model.id)).map(publicModel),
    customBlocks: blocks.map(publicBlock),
  };
  const text = JSON.stringify(file, null, 2);
  try { checkSecrets([text], secrets); }
  catch (error) {
    if (error instanceof FileExportError) throw new PipelineFileError("Export blocked: this pipeline may contain a credential (for example in a prompt or an HTTP header). Remove it and try again.");
    throw error;
  }
  return text;
}

export const PIPELINE_FENCE = "whittle-pipeline";

/**
 * Accepts either the raw JSON file or shared text (Markdown, a chat message, a .txt) that contains a
 * ```whittle-pipeline fenced block. Anything around the block is ignored, so a pasted message works as is.
 */
/**
 * Fenced blocks found by a single line-by-line scan (linear time even on hostile input). An unclosed fence ends
 * the scan, so nothing after it is treated as a block.
 */
function fencedBlocks(text: string): Array<{ info: string; body: string }> {
  const lines = text.split("\n");
  const blocks: Array<{ info: string; body: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^[ \t]*(`{3,}|~{3,})[ \t]*(.*)$/.exec(lines[i]);
    if (!open) continue;
    const marker = open[1];
    let close = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const candidate = lines[j].trim();
      if (candidate.length >= marker.length && candidate[0] === marker[0] && /^(`+|~+)$/.test(candidate)) { close = j; break; }
    }
    if (close < 0) break;
    blocks.push({ info: open[2].trim().toLowerCase(), body: lines.slice(i + 1, close).join("\n") });
    i = close;
  }
  return blocks;
}

/**
 * Accepts the raw JSON file, shared text (Markdown, a chat message, a .txt) containing a ```whittle-pipeline
 * fenced block, or a share code on a line of its own. JSON and fenced data win over share codes, so a code
 * quoted inside a prompt can never replace the pipeline being shared.
 */
export function extractPipelineJson(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) return trimmed;
  const blocks = fencedBlocks(text);
  const fenced = blocks.find((block) => block.info.startsWith(PIPELINE_FENCE));
  if (fenced) return fenced.body;
  // A plain ```json block holding a Whittle file (for example after an editor re-labelled the fence).
  const json = blocks.find((block) => block.info.startsWith("json") && block.body.includes(`"${PIPELINE_FILE_FORMAT}"`));
  if (json) return json.body;
  if (findShareCode(text)) {
    try { return unpackPipeline(text); }
    catch (error) { throw new PipelineFileError(error instanceof PipelinePackError ? error.message : "This share code is damaged."); }
  }
  return trimmed;
}

const NODE_KIND: Record<PipelineNode["type"], string> = {
  start: "Start", model: "Model", agent: "Agent", delegated: "Team (legacy)", custom: "Custom block",
  condition: "Condition", check: "Check", variable: "Set variable", output: "Output",
};

function quote(text: string, max = 600): string {
  const clipped = text.length > max ? `${text.slice(0, max)}…` : text;
  return clipped.split("\n").map((line) => `   > ${line}`).join("\n");
}

/** One-line description of a custom block action for the share summary; names every host it contacts. */
function describeBlockAction(action: CustomBlockDefinition["action"]): string {
  switch (action.kind) {
    case "http": return `http ${action.method} ${action.url}`;
    case "fetch": return `fetch page: GET ${action.urlTemplate ?? "{{value}}"}, up to ${action.maxChars ?? FETCH_DEFAULT_MAX_CHARS} characters`;
    case "search": return action.provider === "brave"
      ? `web search via Brave Search (api.search.brave.com, needs your API key), ${action.count ?? SEARCH_DEFAULT_COUNT} results`
      : `web search via SearXNG at ${action.baseUrl}, ${action.count ?? SEARCH_DEFAULT_COUNT} results`;
    default: return action.kind;
  }
}

/**
 * A shareable, human-readable version of a pipeline file: a Markdown summary of the steps, wiring and
 * required models, followed by the exact data in a ```whittle-pipeline block that Whittle imports.
 * Built from the already-checked JSON text, so it carries no API keys.
 */
export function createPipelineMarkdown(fileText: string): string {
  const file = JSON.parse(fileText) as PipelineFile;
  const { graph } = file.pipeline;
  const labels = new Map(graph.nodes.map((node) => [node.id, node.label || NODE_KIND[node.type]]));
  const models = new Map(file.models.map((model) => [model.id, model]));
  const blocks = new Map(file.customBlocks.map((block) => [block.id, block]));
  const steps = graph.nodes.map((node, index) => {
    const lines = [`${index + 1}. **${labels.get(node.id)}** (${NODE_KIND[node.type]}${node.modelMode && node.modelMode !== "single" ? `, ${node.modelMode}` : ""})`];
    const model = node.modelId ? models.get(node.modelId) : undefined;
    if (model) lines.push(`   - Model: ${model.name} (\`${model.model}\`)`);
    const block = node.customBlockId ? blocks.get(node.customBlockId) : undefined;
    if (block) lines.push(`   - Custom block: ${block.name} (${describeBlockAction(block.action)})`);
    if (node.condition || node.checkOperator) lines.push(`   - Test: ${node.condition ?? node.checkOperator}${node.value ? ` "${node.value}"` : ""}`);
    if (node.variable) lines.push(`   - Variable: ${node.variable}`);
    const next = graph.edges.filter((edge) => edge.from === node.id)
      .map((edge) => `${edge.port === "out" ? "" : `${edge.port}: `}${labels.get(edge.to)}`);
    if (next.length) lines.push(`   - Next: ${next.join(", ")}`);
    if (node.prompt?.trim()) lines.push("   - Instructions:", quote(node.prompt.trim()));
    return lines.join("\n");
  });
  const needed = file.models.map((model) => {
    let host = model.baseUrl;
    try { host = new URL(model.baseUrl).host; } catch { /* keep as written */ }
    return `- ${model.name}: \`${model.model}\` at ${host}`;
  });
  return [
    `# Whittle pipeline: ${file.pipeline.name}`,
    "",
    // Quoted like instructions, so a code fence in the description cannot swallow the data block below.
    ...(file.pipeline.description ? [file.pipeline.description.split("\n").map((line) => `> ${line}`).join("\n"), ""] : []),
    "Shared from Whittle. To use it, open Whittle → Pipelines → **Paste pipeline** and paste this whole text, or import the file. API keys are not included; add your own for the models below.",
    "",
    ...(file.pipeline.exampleInput ? ["## Example input", "", quote(file.pipeline.exampleInput, 2000).replace(/^   > /gm, "> "), ""] : []),
    "## Steps",
    "",
    ...steps,
    "",
    ...(needed.length ? ["## Models needed", "", ...needed, ""] : []),
    ...(file.customBlocks.length ? ["## Custom blocks", "", ...file.customBlocks.map((block) => `- ${block.name} (${describeBlockAction(block.action)})`), ""] : []),
    "## Pipeline data",
    "",
    "Keep this block intact; Whittle reads it when you paste or import.",
    "",
    "```" + PIPELINE_FENCE,
    fileText,
    "```",
    "",
  ].join("\n");
}

export function pipelineMarkdownName(name: string): string {
  return pipelineFileName(name).replace(/\.json$/, ".md");
}

export function pipelineFileName(name: string): string {
  const base = name.trim().replace(/[^\w.-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80) || "pipeline";
  return `${base}.whittle.json`;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function withoutKey<T extends Record<string, unknown>>(value: T): T {
  const copy = { ...value };
  delete copy.apiKey;
  return copy;
}

function sanitizeGraph(graph: PipelineGraph): PipelineGraph {
  return {
    nodes: graph.nodes.map((node) => {
      const clean: Record<string, unknown> = {};
      for (const key of NODE_KEYS) if (node[key] !== undefined) clean[key] = node[key];
      return clean as unknown as PipelineNode;
    }),
    edges: graph.edges.map(({ id, from, to, port, curve }): PipelineEdge => ({
      id, from, to, port,
      ...(curve && Number.isFinite(curve.x) && Number.isFinite(curve.y) && Math.abs(curve.x) <= 100_000 && Math.abs(curve.y) <= 100_000
        ? { curve: { x: curve.x, y: curve.y } } : {}),
    })),
  };
}

function uniqueId(taken: (id: string) => boolean, preferred: string): string {
  return taken(preferred) ? crypto.randomUUID() : preferred;
}

export type PipelineImport = {
  pipeline: SavedPipeline;
  models: StudioModel[];
  customBlocks: CustomBlockDefinition[];
  addedModels: string[];
  addedBlocks: string[];
};

export type ParsedPipelineFile = {
  name: string;
  input: string;
  graph: PipelineGraph;
  /** Models from the file, always without API keys. */
  models: StudioModel[];
  /** Custom blocks from the file, always without API keys. */
  customBlocks: CustomBlockDefinition[];
  description?: string;
  exampleInput?: string;
};

/**
 * Parses and validates a pipeline file without touching any workspace. Keys in the file are dropped,
 * unknown node fields are stripped, and every model or block the graph refers to must be in the file.
 * Used by the browser import and by the headless CLI and MCP server.
 */
export function parsePipelineFile(text: string): ParsedPipelineFile {
  if (text.length > PIPELINE_FILE_MAX_CHARS) throw new PipelineFileError("Pipeline file is larger than 2 MiB.");
  let parsed: unknown;
  const json = extractPipelineJson(text);
  try { parsed = JSON.parse(json); } catch { throw new PipelineFileError("This file is not valid JSON."); }
  if (!record(parsed) || parsed.format !== PIPELINE_FILE_FORMAT) throw new PipelineFileError("This is not a Whittle pipeline file.");
  if (parsed.version !== PIPELINE_FILE_VERSION) throw new PipelineFileError(`Unsupported pipeline file version: ${String(parsed.version)}.`);
  const { pipeline } = parsed;
  if (!record(pipeline) || typeof pipeline.name !== "string" || pipeline.name.length > 100
    || typeof pipeline.input !== "string" || pipeline.input.length > LIMITS.inputChars || !record(pipeline.graph)
    || (pipeline.description !== undefined && !(typeof pipeline.description === "string" && pipeline.description.length <= PIPELINE_TEXT_LIMITS.description))
    || (pipeline.exampleInput !== undefined && !(typeof pipeline.exampleInput === "string" && pipeline.exampleInput.length <= PIPELINE_TEXT_LIMITS.exampleInput))) {
    throw new PipelineFileError("The pipeline in this file is malformed.");
  }
  if (!Array.isArray(parsed.models) || !Array.isArray(parsed.customBlocks)) throw new PipelineFileError("The pipeline file is missing its models or custom blocks.");

  const fileModels = parsed.models.map((model) => record(model) ? withoutKey(model) : model);
  const fileBlocks = parsed.customBlocks.map((block) => record(block) ? withoutKey(block) : block);
  try { validateModels(fileModels); validateCustomBlocks(fileBlocks); }
  catch { throw new PipelineFileError("The models or custom blocks in this file are invalid."); }
  const fileBlockModelIds = fileBlocks.flatMap((block) => block.action.kind === "model" ? [block.action.modelId] : []);
  if (fileBlockModelIds.some((modelId) => !fileModels.some((model) => model.id === modelId))) {
    throw new PipelineFileError("A custom block in this file refers to a model the file does not include.");
  }
  const rawGraph = pipeline.graph;
  if (!Array.isArray(rawGraph.nodes) || !Array.isArray(rawGraph.edges) || rawGraph.nodes.length > LIMITS.nodes || rawGraph.edges.length > 128
    || !rawGraph.nodes.every(record) || !rawGraph.edges.every(record)) {
    throw new PipelineFileError("The pipeline graph in this file is invalid.");
  }
  // Unknown fields (for example from a newer Whittle) are dropped before validation.
  const graph = sanitizeGraph(rawGraph as unknown as PipelineGraph);
  if (!isValidSavedGraph(graph, fileModels, fileBlocks)) throw new PipelineFileError("The pipeline graph in this file is invalid.");
  const fileModelIds = new Set(fileModels.map((model) => model.id));
  const fileBlockIds = new Set(fileBlocks.map((block) => block.id));
  if (graph.nodes.some((node) => nodeModelIds(node).some((id) => !fileModelIds.has(id)) || (node.customBlockId !== undefined && !fileBlockIds.has(node.customBlockId)))) {
    throw new PipelineFileError("The pipeline refers to a model or custom block that the file does not include.");
  }
  return {
    name: pipeline.name, input: pipeline.input, graph, models: fileModels, customBlocks: fileBlocks,
    ...(typeof pipeline.description === "string" && pipeline.description.trim() ? { description: pipeline.description.trim() } : {}),
    ...(typeof pipeline.exampleInput === "string" && pipeline.exampleInput.trim() ? { exampleInput: pipeline.exampleInput.trim() } : {}),
  };
}

/**
 * Parses a pipeline file and merges it into the workspace. Models are matched by endpoint and model ID,
 * custom blocks by name and identical action; anything new is added (models without keys). The pipeline
 * itself is always added as a new, unsaved draft so it is reviewed before it can run.
 */
export function importPipelineFile(
  text: string,
  workspace: { models: StudioModel[]; customBlocks: CustomBlockDefinition[]; pipelines: SavedPipeline[] },
): PipelineImport {
  if (text.length > PIPELINE_FILE_MAX_CHARS) throw new PipelineFileError("Pipeline file is larger than 2 MiB.");
  if (workspace.pipelines.length >= 100) throw new PipelineFileError("You can save up to 100 pipelines. Delete one before importing.");
  const parsed = parsePipelineFile(text);
  const { name: fileName, input: fileInput, graph, models: fileModels, customBlocks: fileBlocks } = parsed;

  const models = [...workspace.models];
  const modelMap = new Map<string, string>();
  const addedModels: string[] = [];
  for (const fileModel of fileModels) {
    const matches = models.filter((model) => model.baseUrl === fileModel.baseUrl && model.model === fileModel.model && (model.api ?? "openai") === (fileModel.api ?? "openai"));
    const match = matches.find((model) => model.id === fileModel.id) ?? matches[0];
    if (match) { modelMap.set(fileModel.id, match.id); continue; }
    const id = uniqueId((candidate) => models.some((model) => model.id === candidate), fileModel.id);
    models.push({ ...fileModel, id });
    modelMap.set(fileModel.id, id);
    addedModels.push(fileModel.name);
  }
  if (models.length > LIMITS.models) throw new PipelineFileError(`Importing would exceed the ${LIMITS.models}-model limit.`);
  const mapModel = (id: string) => modelMap.get(id) ?? id;

  const customBlocks = [...workspace.customBlocks];
  const blockMap = new Map<string, string>();
  const addedBlocks: string[] = [];
  for (const fileBlock of fileBlocks) {
    const action = fileBlock.action.kind === "model" ? { ...fileBlock.action, modelId: mapModel(fileBlock.action.modelId) } : fileBlock.action;
    const actionJson = stableJson(action);
    const matches = customBlocks.filter((block) => block.name === fileBlock.name && stableJson(block.action) === actionJson);
    const match = matches.find((block) => block.id === fileBlock.id) ?? matches[0];
    if (match) { blockMap.set(fileBlock.id, match.id); continue; }
    const id = uniqueId((candidate) => customBlocks.some((block) => block.id === candidate), fileBlock.id);
    customBlocks.push({ id, name: fileBlock.name, action });
    blockMap.set(fileBlock.id, id);
    addedBlocks.push(fileBlock.name);
  }
  if (customBlocks.length > LIMITS.customBlocks) throw new PipelineFileError(`Importing would exceed the ${LIMITS.customBlocks}-custom-block limit.`);

  const remapped: PipelineGraph = {
    nodes: graph.nodes.map((node) => ({
      ...node,
      ...(node.modelId ? { modelId: mapModel(node.modelId) } : {}),
      ...(node.validatorModelId ? { validatorModelId: mapModel(node.validatorModelId) } : {}),
      ...(node.workerModelIds ? { workerModelIds: node.workerModelIds.map(mapModel) } : {}),
      ...(node.leaderPool ? { leaderPool: node.leaderPool.map(mapModel) } : {}),
      ...(node.workerPool ? { workerPool: node.workerPool.map(mapModel) } : {}),
      ...(node.customBlockId ? { customBlockId: blockMap.get(node.customBlockId) ?? node.customBlockId } : {}),
    })),
    edges: graph.edges,
  };
  if (!isValidSavedGraph(remapped, models, customBlocks)) throw new PipelineFileError("The pipeline could not be matched to this workspace's models and blocks.");

  const baseName = fileName.trim() || "Imported pipeline";
  const name = (workspace.pipelines.some((existing) => existing.name === baseName) ? `${baseName} (imported)` : baseName).slice(0, 100);
  return {
    pipeline: { id: crypto.randomUUID(), name, graph: remapped, input: fileInput, saved: false, ...(parsed.description ? { description: parsed.description } : {}), ...(parsed.exampleInput ? { exampleInput: parsed.exampleInput } : {}) },
    models, customBlocks, addedModels, addedBlocks,
  };
}
