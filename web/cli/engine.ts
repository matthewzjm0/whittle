// Headless run engine shared by the CLI and the MCP server. Server-only (reads files); it reuses
// the browser-safe runner and parser and never duplicates their validation.
import { promises as fs } from "node:fs";
import path from "node:path";
import { parsePipelineFile, PIPELINE_FILE_MAX_CHARS, PipelineFileError } from "../components/pipeline/pipeline-file";
import type { ParsedPipelineFile } from "../components/pipeline/pipeline-file";
import { AUTO_PIPELINE_OUTPUT_TOKENS } from "../components/pipeline/response-settings";
import { validateRunBudget, withRunBudget } from "../lib/pipeline/budget";
import type { BudgetSpend, RunBudget } from "../lib/pipeline/budget";
import { LIMITS, PipelineError, safeError } from "../lib/pipeline/limits";
import { reachableModelCalls, reachableNodes } from "../lib/pipeline/reach";
import { runPipeline } from "../lib/pipeline/runner";
import { createWorkspaceTools } from "../lib/pipeline/tools";
import { nodeTools, webResearchFromEnv } from "../lib/pipeline/research";
import type { WebResearchConfig } from "../lib/pipeline/research";
import type { AgentTools, Complete, CustomHttp, PipelineEvent, StudioModel, TokenUsage } from "../lib/pipeline/types";
import { validateGraph } from "../lib/pipeline/validation";
import { applyKeys, type Env, type KeyReport } from "./keys";
import { hasBrand, markBrand } from "../lib/pipeline/brand";

export type { ParsedPipelineFile } from "../components/pipeline/pipeline-file";

/** A friendly, already-safe error for setup problems (bad file, missing tools). */
const SETUP_ERROR = Symbol.for("whittle.SetupError");
export class SetupError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean { return hasBrand(value, SETUP_ERROR); }
  constructor(message?: string) { super(message); this.name = "SetupError"; markBrand(this, SETUP_ERROR); }
}

/** UTF-8 can take up to four bytes per character; the parser enforces the character limit. */
const MAX_FILE_BYTES = PIPELINE_FILE_MAX_CHARS * 4;

/** Reads and validates a pipeline file from disk. Errors are short and safe to show. */
export async function loadPipelineFile(file: string): Promise<ParsedPipelineFile> {
  let text: string;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new SetupError(`${path.basename(file)} is not a regular file.`);
    if (stat.size > MAX_FILE_BYTES) throw new SetupError("Pipeline file is larger than 2 MiB.");
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if (error instanceof SetupError) throw error;
    throw new SetupError(`Cannot read pipeline file ${path.basename(file)}.`);
  }
  return parsePipelineText(text);
}

export function parsePipelineText(text: string): ParsedPipelineFile {
  try { return parsePipelineFile(text.replace(/^﻿/, "")); }
  catch (error) {
    if (error instanceof PipelineFileError) throw new SetupError(error.message);
    throw new SetupError("The pipeline file is invalid.");
  }
}

function usedModels(pipeline: ParsedPipelineFile): StudioModel[] {
  const ids = new Set(reachableModelCalls(pipeline.graph, pipeline.customBlocks, pipeline.models).map((call) => call.modelId));
  const used = pipeline.models.filter((model) => ids.has(model.id));
  return used.length ? used : pipeline.models;
}

/** Mirrors the studio's automatic pipeline output cap: 4096 tokens, at most half the smallest context window. */
export function defaultOutputTokens(pipeline: ParsedPipelineFile): number {
  const windows = usedModels(pipeline).map((model) => model.contextWindow);
  const smallest = windows.length ? Math.min(...windows) : Number.POSITIVE_INFINITY;
  return Math.max(1, Math.min(AUTO_PIPELINE_OUTPUT_TOKENS, LIMITS.outputTokens, Math.floor(smallest / 2)));
}

export type ValidationReport = {
  name: string;
  /** False when the graph cannot run; missing keys are warnings, not errors. */
  ok: boolean;
  errors: string[];
  warnings: string[];
  blocks: number;
  /** Reachable blocks that use file tools: Agent blocks and Model blocks with `tools.files`. */
  agentBlocks: number;
  /** Reachable blocks that get the built-in web tools with the environment's search provider. */
  webToolBlocks: number;
  /** True when WHITTLE_SEARCH_PROVIDER (and its address or key) configures web research. */
  webResearch: boolean;
  /** Reachable custom blocks that make network requests (HTTP API, Fetch page, Web search). */
  httpBlocks: number;
  models: Array<{ id: string; name: string; model: string; host: string; keyAvailable: boolean; keyVariable?: string }>;
  /** True when every model that is not on this machine has a key in the environment. */
  keysAvailable: boolean;
  keys: KeyReport;
};

function host(baseUrl: string): string {
  try { return new URL(baseUrl).host; } catch { return ""; }
}

/** Validation without model calls: graph checks as a run would apply them, plus key availability. */
export function validatePipeline(pipeline: ParsedPipelineFile, env: Env, options: { agentToolsEnabled?: boolean } = {}): ValidationReport {
  const errors = validateGraph(pipeline.graph, pipeline.models, pipeline.customBlocks);
  const reachable = errors.length ? [] : reachableNodes(pipeline.graph);
  if (reachable.some((node) => node.type === "delegated")) errors.push(new PipelineError("legacyTeam").message);
  const webConfig = webResearchFromEnv(env);
  const agentBlocks = reachable.filter((node) => nodeTools(node, false).files).length;
  const webToolBlocks = reachable.filter((node) => nodeTools(node, !!webConfig).web).length;
  // Every custom block that makes network requests: HTTP API, Fetch page and Web search.
  const networkKinds = new Set(["http", "fetch", "search"]);
  const httpBlocks = reachable.filter((node) => node.type === "custom"
    && networkKinds.has(pipeline.customBlocks.find((block) => block.id === node.customBlockId)?.action.kind ?? "")).length;
  const { report } = applyKeys(pipeline.models, pipeline.customBlocks, env);
  const warnings: string[] = [];
  for (const model of report.models) {
    if (model.invalid) warnings.push(`${model.invalid} is set but is not a valid key (no spaces or control characters allowed).`);
    else if (!model.variable && !model.local) warnings.push(`No API key for model "${model.name}". Set ${model.candidates.join(" or ")}.`);
  }
  for (const block of report.blocks) {
    if (block.refused) warnings.push(`Key for block "${block.name}" was not used: ${block.refused}.`);
  }
  for (const block of report.blocks) if (block.invalid) warnings.push(`${block.invalid} is set but is not a valid key.`);
  if (agentBlocks && !options.agentToolsEnabled) {
    warnings.push("This pipeline has Agent blocks or Model blocks with file tools; they need agent file tools (--allow-agent-tools, or WHITTLE_ALLOW_AGENT_TOOLS=true for the MCP server).");
  }
  if (env.WHITTLE_SEARCH_PROVIDER?.trim() && !webConfig) {
    warnings.push("WHITTLE_SEARCH_PROVIDER is set but incomplete: use searxng with WHITTLE_SEARXNG_URL, or brave with WHITTLE_BRAVE_KEY. Web tools are off.");
  }
  return {
    name: pipeline.name.trim() || "Untitled pipeline",
    ok: errors.length === 0,
    errors,
    warnings,
    blocks: pipeline.graph.nodes.length,
    agentBlocks,
    webToolBlocks,
    webResearch: !!webConfig,
    httpBlocks,
    models: pipeline.models.map((model) => {
      const entry = report.models.find((item) => item.id === model.id)!;
      return {
        id: model.id, name: model.name, model: model.model, host: host(model.baseUrl),
        keyAvailable: !!entry.variable || entry.local, ...(entry.variable ? { keyVariable: entry.variable } : {}),
      };
    }),
    keysAvailable: report.missing.length === 0 && report.invalid.length === 0,
    keys: report,
  };
}

/** Builds agent file tools confined to one folder, creating it if needed. */
export async function createAgentTools(root: string): Promise<AgentTools> {
  const absolute = path.resolve(/*turbopackIgnore: true*/ root);
  try {
    await fs.mkdir(absolute, { recursive: true });
    return await createWorkspaceTools({ root: absolute });
  } catch {
    throw new SetupError(`Cannot use agent workspace folder ${absolute}.`);
  }
}

export type RunStatus = "running" | "completed" | "failed" | "stopped";
export type RunResult = {
  status: Exclude<RunStatus, "running">;
  output?: string;
  error?: string;
  usage?: TokenUsage;
  spent: BudgetSpend;
};

export type StartRunOptions = {
  pipeline: ParsedPipelineFile;
  env: Env;
  input: string;
  budget?: RunBudget;
  maxOutputTokens?: number;
  maxCheckRetries?: number;
  complete: Complete;
  customHttp?: CustomHttp;
  agentTools?: AgentTools;
  /** Search provider for web tools; defaults to WHITTLE_SEARCH_PROVIDER and friends in `env`. */
  webResearch?: WebResearchConfig;
  /** Aborting this stops the run; the result is "stopped" with a cancellation message. */
  signal?: AbortSignal;
  /** Every runner event, with a budget stop reason substituted into the final error event. */
  onEvent?: (event: PipelineEvent) => void;
  now?: () => number;
};

export type StartedRun = { spent(): BudgetSpend; result: Promise<RunResult> };

export const CANCELLED_MESSAGE = "Run cancelled.";

/**
 * Starts a pipeline run with keys from the environment and the given budget. The returned promise
 * never rejects: setup problems, runner errors, budget stops and cancellation all become results.
 */
export function startRun(options: StartRunOptions): StartedRun {
  const now = options.now ?? Date.now;
  const started = now();
  const idle: BudgetSpend = { cost: 0, costKnown: true, modelCalls: 0, elapsedMs: 0 };
  const fail = (error: string): StartedRun => {
    const spent = { ...idle, elapsedMs: now() - started };
    return { spent: () => spent, result: Promise.resolve({ status: "failed", error, spent }) };
  };

  const { pipeline, input } = options;
  let budget: RunBudget;
  try { budget = validateRunBudget(options.budget ?? {}); }
  catch { return fail("The run budget is invalid."); }
  if (input.length > LIMITS.inputChars) return fail(`Input is longer than ${LIMITS.inputChars} characters.`);
  const report = validatePipeline(pipeline, options.env, { agentToolsEnabled: !!options.agentTools });
  if (!report.ok) return fail(report.errors.join(" "));
  if (report.agentBlocks && !options.agentTools) {
    return fail("This pipeline has Agent blocks (or Model blocks with file tools), which need agent file tools. Enable them explicitly (--allow-agent-tools, or WHITTLE_ALLOW_AGENT_TOOLS=true for the MCP server).");
  }
  const maxOutputTokens = options.maxOutputTokens ?? defaultOutputTokens(pipeline);
  const { models, customBlocks } = applyKeys(pipeline.models, pipeline.customBlocks, options.env);
  const run = withRunBudget(options.complete, budget, options.signal, now);
  const webResearch = options.webResearch ?? webResearchFromEnv(options.env);

  const result = (async (): Promise<RunResult> => {
    let output: string | undefined;
    let usage: TokenUsage | undefined;
    let error: string | undefined;
    try {
      for await (const event of runPipeline({
        graph: pipeline.graph, models, customBlocks, input, maxOutputTokens,
        ...(options.maxCheckRetries === undefined ? {} : { maxCheckRetries: options.maxCheckRetries }),
        complete: run.complete,
        ...(options.customHttp ? { customHttp: options.customHttp } : {}),
        ...(options.agentTools ? { agentTools: options.agentTools } : {}),
        ...(webResearch ? { webResearch } : {}),
        signal: run.signal,
      })) {
        let emitted = event;
        if (event.type === "error") {
          error = run.stopReason()?.message ?? (options.signal?.aborted ? CANCELLED_MESSAGE : event.error ?? "Pipeline failed.");
          emitted = { ...event, error };
        } else if (event.type === "complete") {
          output = event.output ?? "";
          usage = event.usage;
        }
        options.onEvent?.(emitted);
      }
    } catch (caught) {
      error ??= run.stopReason()?.message ?? (options.signal?.aborted ? CANCELLED_MESSAGE : safeError(caught).message);
    } finally {
      run.dispose();
    }
    const spent = run.spent();
    if (output !== undefined && error === undefined) return { status: "completed", output, ...(usage ? { usage } : {}), spent };
    const stopped = run.stopReason() !== undefined || !!options.signal?.aborted;
    return { status: stopped ? "stopped" : "failed", error: error ?? "The pipeline ended without an output.", spent };
  })();

  return { spent: () => run.spent(), result };
}

export function executeRun(options: StartRunOptions): Promise<RunResult> {
  return startRun(options).result;
}
