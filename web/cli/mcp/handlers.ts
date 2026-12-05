// MCP tool handlers as plain async functions, independent of the stdio transport (see server.ts),
// so they can be tested with a fake model adapter. Runs execute in-process through the server's
// RunManager with history kept in memory only; API keys come from the environment at run start.
import { openInWhittleUrl, pipelineDiagram, planForClaude } from "./claude-plan";
import { promises as fs } from "node:fs";
import path from "node:path";
import { BUDGET_LIMITS } from "../../lib/pipeline/budget";
import type { RunBudget } from "../../lib/pipeline/budget";
import { RUN_LIMITS, RunManager, validateRunId, validateRunStart } from "../../lib/pipeline/jobs";
import type { RunEvent, RunSummary } from "../../lib/pipeline/jobs";
import { LIMITS, safeError } from "../../lib/pipeline/limits";
import { webResearchFromEnv } from "../../lib/pipeline/research";
import type { AgentTools, Complete, CustomHttp } from "../../lib/pipeline/types";
import { durationBudget, UsageError } from "../args";
import { defaultOutputTokens, parsePipelineText, SetupError, validatePipeline } from "../engine";
import type { ParsedPipelineFile, ValidationReport } from "../engine";
import { applyKeys, type Env } from "../keys";
import { createPipelineFile, createPipelineMarkdown, pipelineFileName } from "../../components/pipeline/pipeline-file";
import { hasBrand, markBrand } from "../../lib/pipeline/brand";

export const PIPELINE_SUFFIX = ".whittle.json";
const MAX_LISTED = 200;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const RECENT_EVENTS = 20;
const EVENT_OUTPUT_CHARS = 500;
const RESULT_OUTPUT_CHARS = 100_000;

/** A safe message for the MCP client; anything else is reported generically. */
const MCP_TOOL_ERROR = Symbol.for("whittle.McpToolError");
export class McpToolError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean { return hasBrand(value, MCP_TOOL_ERROR); }
  constructor(message?: string) { super(message); this.name = "McpToolError"; markBrand(this, MCP_TOOL_ERROR); }
}

export type McpConfig = {
  /** Caps applied when the caller omits them, and ceilings the caller cannot raise (WHITTLE_MCP_MAX_*). */
  defaultMaxModelCalls: number;
  defaultMaxDurationMs: number;
  defaultMaxCostUsd?: number;
  /** Longest a run_pipeline call with wait=true blocks before returning a still-running run. */
  maxWaitMs: number;
  agentTools: boolean;
};

/**
 * maxWaitMs stays under the 60-second request timeout many MCP clients use (OpenCode, the MCP SDK default), so a
 * waiting call returns its run_id instead of timing out while the run goes on; progress is also reported while waiting.
 */
export const MCP_DEFAULTS = { maxModelCalls: 50, maxDurationMs: 30 * 60_000, maxWaitMs: 45_000, maxWaitCeilingMs: 30 * 60_000 } as const;
/** How often a waiting run_pipeline call reports progress (clients that support it reset their timeout on each). */
export const MCP_PROGRESS_INTERVAL_MS = 10_000;

/** Reads WHITTLE_MCP_* settings. Values are validated and never exceed the runner's hard limits. */
export function mcpConfigFromEnv(env: Env): McpConfig {
  const set = (name: string) => env[name] !== undefined && env[name]!.trim() !== "" ? env[name]!.trim() : undefined;
  const calls = set("WHITTLE_MCP_MAX_CALLS");
  if (calls !== undefined && !(/^\d+$/.test(calls) && Number(calls) >= 1 && Number(calls) <= LIMITS.pipelineModelCalls)) {
    throw new UsageError(`WHITTLE_MCP_MAX_CALLS must be a whole number from 1 to ${LIMITS.pipelineModelCalls}.`);
  }
  const cost = set("WHITTLE_MCP_MAX_COST");
  if (cost !== undefined && !(/^\d+(?:\.\d+)?$/.test(cost) && Number(cost) > 0 && Number(cost) <= BUDGET_LIMITS.maxCostUsd)) {
    throw new UsageError(`WHITTLE_MCP_MAX_COST must be a number greater than 0 and at most ${BUDGET_LIMITS.maxCostUsd}.`);
  }
  const time = set("WHITTLE_MCP_MAX_TIME");
  const wait = set("WHITTLE_MCP_WAIT_TIMEOUT");
  const maxWaitMs = wait === undefined ? MCP_DEFAULTS.maxWaitMs : durationBudget("WHITTLE_MCP_WAIT_TIMEOUT", wait);
  if (maxWaitMs > MCP_DEFAULTS.maxWaitCeilingMs) throw new UsageError("WHITTLE_MCP_WAIT_TIMEOUT must be at most 30m.");
  return {
    defaultMaxModelCalls: calls === undefined ? MCP_DEFAULTS.maxModelCalls : Number(calls),
    defaultMaxDurationMs: time === undefined ? MCP_DEFAULTS.maxDurationMs : durationBudget("WHITTLE_MCP_MAX_TIME", time),
    ...(cost === undefined ? {} : { defaultMaxCostUsd: Number(cost) }),
    maxWaitMs,
    agentTools: ["1", "true", "yes", "on"].includes((env.WHITTLE_ALLOW_AGENT_TOOLS ?? "").trim().toLowerCase()),
  };
}

export type McpContext = {
  /** Folder holding the .whittle.json files. Only files directly in it (or resolving inside it) can be used. */
  dir: string;
  env: Env;
  complete: Complete;
  customHttp: CustomHttp;
  config: McpConfig;
  /** Only called when config.agentTools is true. */
  agentTools?: () => Promise<AgentTools | undefined>;
  /**
   * Run manager to use. The network endpoint passes the web app's manager so agent-started runs share its
   * persisted history (Runs tab) and concurrency limit; the stdio server keeps its own in-memory one.
   */
  manager?: RunManager;
  now?: () => number;
};

type Loaded = { file: string; pipeline: ParsedPipelineFile };

function record(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new McpToolError("Arguments must be an object.");
  return value as Record<string, unknown>;
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** Rejects anything but a plain file name: no separators, no "..", no hidden files, no NUL. */
function safeFileName(name: string): string | undefined {
  if (!name || name.length > 255 || /[/\\\0]/.test(name) || name.startsWith(".")) return undefined;
  return name.endsWith(PIPELINE_SUFFIX) ? name : `${name}${PIPELINE_SUFFIX}`;
}

function clip(text: string | undefined, max: number): string | undefined {
  if (text === undefined || text.length <= max) return text;
  return `${text.slice(0, max)}\n... [truncated ${text.length - max} characters]`;
}


/**
 * Whether a max_cost_usd cap can work: every model either has per-token prices in the file or is served by OpenRouter,
 * which reports the cost of each call. Otherwise a run with a cost cap stops at its first model call.
 */
export function costLimitSupported(pipeline: ParsedPipelineFile): boolean {
  return pipeline.models.every((model) => {
    if (model.inputCostPerMillion !== undefined || model.outputCostPerMillion !== undefined) return true;
    try { return new URL(model.baseUrl).hostname === "openrouter.ai"; } catch { return false; }
  });
}

export function createMcpHandlers(context: McpContext) {
  const now = context.now ?? Date.now;
  let tools: Promise<AgentTools | undefined> | undefined;
  const manager = context.manager ?? new RunManager({
    dir: null,
    complete: () => context.complete,
    customHttp: context.customHttp,
    ...(context.config.agentTools && context.agentTools ? { agentTools: () => (tools ??= context.agentTools!()) } : {}),
    now,
  });
  const names = new Map<string, string>();

  async function settledWithin(id: string, ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([manager.settled(id), new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function root(): Promise<string> {
    try {
      const real = await fs.realpath(context.dir);
      if (!(await fs.stat(real)).isDirectory()) throw new Error("not a directory");
      return real;
    } catch {
      throw new McpToolError("The pipelines folder is not available.");
    }
  }

  /** Resolves a file name inside the folder, refusing symlinks or paths that lead outside it. */
  async function resolveFile(rootReal: string, fileName: string): Promise<string | undefined> {
    let real: string;
    try { real = await fs.realpath(path.join(/*turbopackIgnore: true*/ rootReal, fileName)); }
    catch { return undefined; }
    if (!inside(rootReal, real)) throw new McpToolError(`"${fileName}" resolves outside the pipelines folder.`);
    return real;
  }

  async function readPipeline(real: string): Promise<ParsedPipelineFile> {
    try {
      const stat = await fs.stat(real);
      if (!stat.isFile()) throw new SetupError("Not a regular file.");
      if (stat.size > MAX_FILE_BYTES) throw new SetupError("Pipeline file is larger than 8 MiB.");
      return parsePipelineText(await fs.readFile(real, "utf8"));
    } catch (error) {
      throw new McpToolError(error instanceof SetupError ? error.message : "Cannot read the pipeline file.");
    }
  }

  async function pipelineFiles(rootReal: string): Promise<string[]> {
    let entries: string[];
    try { entries = await fs.readdir(rootReal); }
    catch { throw new McpToolError("The pipelines folder cannot be read."); }
    return entries.filter((entry) => entry.endsWith(PIPELINE_SUFFIX) && !entry.startsWith(".")).sort().slice(0, MAX_LISTED);
  }

  /** Accepts a file name (with or without .whittle.json) or a pipeline's display name if it is unique. */
  async function load(nameValue: unknown): Promise<Loaded> {
    if (typeof nameValue !== "string" || !nameValue.trim()) throw new McpToolError("name is required.");
    const name = nameValue.trim();
    const rootReal = await root();
    const fileName = safeFileName(name);
    const isPathLike = /[/\\\0]/.test(name) || name.startsWith(".");
    if (isPathLike) throw new McpToolError("name must be a pipeline file name from list_pipelines, not a path.");
    if (fileName) {
      const real = await resolveFile(rootReal, fileName);
      if (real) return { file: fileName, pipeline: await readPipeline(real) };
    }
    const matches: Loaded[] = [];
    for (const file of await pipelineFiles(rootReal)) {
      try {
        const real = await resolveFile(rootReal, file);
        if (!real) continue;
        const pipeline = await readPipeline(real);
        if (pipeline.name.trim() === name) matches.push({ file, pipeline });
      } catch { /* Unreadable or escaping files are not matched by display name. */ }
    }
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) throw new McpToolError(`More than one pipeline is named "${name}"; use its file name.`);
    throw new McpToolError(`No pipeline named "${name}" in the pipelines folder.`);
  }

  function describe(file: string, report: ValidationReport, pipeline?: ParsedPipelineFile) {
    return {
      name: report.name,
      ...(pipeline?.description ? { description: pipeline.description } : {}),
      ...(pipeline?.exampleInput ? { example_input: pipeline.exampleInput } : {}),
      file,
      valid: report.ok,
      blocks: report.blocks,
      agent_blocks: report.agentBlocks,
      web_tool_blocks: report.webToolBlocks,
      http_blocks: report.httpBlocks,
      models: report.models.map((model) => ({ name: model.name, model: model.model, host: model.host, key_available: model.keyAvailable })),
      keys_available: report.keysAvailable,
      ...(pipeline ? { cost_limit_supported: costLimitSupported(pipeline) } : {}),
    };
  }

  async function listPipelines() {
    const rootReal = await root();
    const pipelines: Array<Record<string, unknown>> = [];
    for (const file of await pipelineFiles(rootReal)) {
      try {
        const real = await resolveFile(rootReal, file);
        if (!real) continue;
        const pipeline = await readPipeline(real);
        pipelines.push(describe(file, validatePipeline(pipeline, context.env, { agentToolsEnabled: context.config.agentTools }), pipeline));
      } catch (error) {
        pipelines.push({ file, valid: false, error: error instanceof McpToolError ? error.message : "Cannot read the pipeline file." });
      }
    }
    return { pipelines, agent_tools_enabled: context.config.agentTools };
  }

  async function validate(args: unknown) {
    const { file, pipeline } = await load(record(args).name);
    const report = validatePipeline(pipeline, context.env, { agentToolsEnabled: context.config.agentTools });
    return { ...describe(file, report, pipeline), errors: report.errors, warnings: report.warnings, diagram: pipelineDiagram(planForClaude(pipeline)), open_url: openInWhittleUrl(file, context.env) };
  }

  function eventView(event: RunEvent, labels: Map<string, string> | undefined) {
    return {
      seq: event.seq,
      type: event.type,
      ...(event.nodeId ? { block: labels?.get(event.nodeId) ?? event.nodeId } : {}),
      ...(event.iteration === undefined ? {} : { iteration: event.iteration }),
      ...(event.tool ? { tool: event.tool } : {}),
      ...(event.output === undefined || event.type === "complete" ? {} : { output: clip(event.output, EVENT_OUTPUT_CHARS) }),
      ...(event.error ? { error: event.error } : {}),
      ...(event.usage ? { usage: event.usage } : {}),
    };
  }

  const labelsByRun = new Map<string, Map<string, string>>();

  function view(run: RunSummary, events: RunEvent[]) {
    const budgetStop = run.stoppedBy === "budget";
    const status = budgetStop ? "stopped" : run.status === "interrupted" ? "failed" : run.status;
    return {
      run_id: run.id,
      pipeline: run.pipelineName,
      file: names.get(run.id),
      status,
      ...(status === "stopped" ? { stopped_by: budgetStop ? "budget" : "user" } : {}),
      ...(run.output === undefined ? {} : { output: clip(run.output, RESULT_OUTPUT_CHARS) }),
      ...(run.error ? { error: run.error } : {}),
      cost_usd: run.spend.costKnown ? run.spend.cost : null,
      cost_known: run.spend.costKnown,
      model_calls: run.spend.modelCalls,
      elapsed_seconds: Math.round(((run.finishedAt ?? now()) - run.createdAt) / 100) / 10,
      budget: {
        ...(run.budget.maxCostUsd === undefined ? {} : { max_cost_usd: run.budget.maxCostUsd }),
        ...(run.budget.maxModelCalls === undefined ? {} : { max_model_calls: run.budget.maxModelCalls }),
        ...(run.budget.maxDurationMs === undefined ? {} : { max_duration_seconds: run.budget.maxDurationMs / 1000 }),
      },
      ...(run.usage ? { usage: run.usage } : {}),
      recent_events: events.map((event) => eventView(event, labelsByRun.get(run.id))),
    };
  }

  function snapshot(id: string) {
    const found = manager.get(id, 0);
    if (!found) throw new McpToolError("Unknown run_id. Runs are kept in memory until the MCP server stops.");
    const recent = manager.get(id, Math.max(0, found.run.eventCount - RECENT_EVENTS))!;
    return view(recent.run, recent.events.slice(-RECENT_EVENTS));
  }

  function runId(value: unknown): string {
    try { return validateRunId(value); }
    catch { throw new McpToolError("run_id must be a run ID returned by run_pipeline."); }
  }

  function budgetFrom(args: Record<string, unknown>): RunBudget {
    const { max_cost_usd: cost, max_model_calls: calls, max_duration_seconds: seconds } = args;
    if (cost !== undefined && !(typeof cost === "number" && Number.isFinite(cost) && cost > 0 && cost <= BUDGET_LIMITS.maxCostUsd)) {
      throw new McpToolError(`max_cost_usd must be greater than 0 and at most ${BUDGET_LIMITS.maxCostUsd}.`);
    }
    if (calls !== undefined && !(Number.isInteger(calls) && (calls as number) >= 1 && (calls as number) <= LIMITS.pipelineModelCalls)) {
      throw new McpToolError(`max_model_calls must be a whole number from 1 to ${LIMITS.pipelineModelCalls}.`);
    }
    const maxSeconds = BUDGET_LIMITS.maxDurationMs / 1000;
    if (seconds !== undefined && !(typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 1 && seconds <= maxSeconds)) {
      throw new McpToolError(`max_duration_seconds must be from 1 to ${maxSeconds}.`);
    }
    // The operator's WHITTLE_MCP_MAX_* values are ceilings: an agent may ask for less, never more.
    const ceilingCost = context.config.defaultMaxCostUsd;
    const requestedCost = cost as number | undefined;
    const maxCostUsd = requestedCost === undefined ? ceilingCost : ceilingCost === undefined ? requestedCost : Math.min(requestedCost, ceilingCost);
    return {
      ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
      maxModelCalls: Math.min((calls as number | undefined) ?? context.config.defaultMaxModelCalls, context.config.defaultMaxModelCalls),
      maxDurationMs: Math.min(seconds === undefined ? context.config.defaultMaxDurationMs : Math.round((seconds as number) * 1000), context.config.defaultMaxDurationMs),
    };
  }

  /**
   * Loads, validates and starts a library pipeline with keys from the server environment. Shared by run_pipeline
   * and the server's scheduled runs (lib/server/schedules.ts) so both start runs the same way.
   */
  async function startLibraryRun(options: { name: unknown; input?: string; budget: RunBudget; webhookUrl?: string; requireKeys?: boolean }) {
    const { file, pipeline } = await load(options.name);
    const report = validatePipeline(pipeline, context.env, { agentToolsEnabled: context.config.agentTools });
    if (!report.ok) throw new McpToolError(`The pipeline is invalid: ${report.errors.join(" ")}`);
    if (report.agentBlocks && !context.config.agentTools) {
      throw new McpToolError("This pipeline has Agent blocks (or Model blocks with file tools), which need agent file tools. Start the MCP server with WHITTLE_ALLOW_AGENT_TOOLS=true to allow them.");
    }
    // Sharing the web app's manager: keep one slot free so agents can never lock people out of their own runs.
    if (context.manager && manager.running() >= RUN_LIMITS.concurrent - 1) {
      throw new McpToolError("The server is busy with other runs; one slot is kept free for the web app. Try again when a run finishes.");
    }
    if (options.requireKeys && !report.keysAvailable) {
      const missing = report.warnings.filter((warning) => /key/i.test(warning)).join(" ");
      throw new McpToolError(`Missing API keys on the server. ${missing || "Set them in the server's environment."}`);
    }
    const { models, customBlocks } = applyKeys(pipeline.models, pipeline.customBlocks, context.env);
    const webResearch = webResearchFromEnv(context.env);
    let summary: RunSummary;
    try {
      const request = validateRunStart({
        graph: pipeline.graph, models, customBlocks,
        input: options.input ?? pipeline.input,
        maxOutputTokens: defaultOutputTokens(pipeline),
        budget: options.budget,
        ...(webResearch ? { webResearch } : {}),
        pipelineName: report.name.slice(0, 128),
        ...(options.webhookUrl ? { webhookUrl: options.webhookUrl } : {}),
      });
      summary = await manager.start(request);
    } catch (error) {
      throw new McpToolError(safeError(error).message);
    }
    return { file, pipeline, report, summary };
  }

  async function run(argsValue: unknown, options: { onWaitProgress?: (elapsedMs: number) => void | Promise<void> } = {}) {
    const args = record(argsValue);
    if (args.input !== undefined && typeof args.input !== "string") throw new McpToolError("input must be a string.");
    if (typeof args.input === "string" && args.input.length > LIMITS.inputChars) throw new McpToolError(`input is longer than ${LIMITS.inputChars} characters.`);
    if (args.wait !== undefined && typeof args.wait !== "boolean") throw new McpToolError("wait must be true or false.");
    const budget = budgetFrom(args);
    const { file, pipeline, report, summary } = await startLibraryRun({ name: args.name, ...(typeof args.input === "string" ? { input: args.input } : {}), budget });
    // Forget labels of runs the manager has pruned from its bounded history.
    for (const id of names.keys()) if (!manager.get(id)) { names.delete(id); labelsByRun.delete(id); }
    names.set(summary.id, file);
    labelsByRun.set(summary.id, new Map(pipeline.graph.nodes.map((node) => [node.id, node.label || node.type])));
    if (args.wait === true) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const started = now();
      const ticker = options.onWaitProgress
        ? setInterval(() => { void Promise.resolve(options.onWaitProgress!(now() - started)).catch(() => {}); }, MCP_PROGRESS_INTERVAL_MS)
        : undefined;
      try {
        await Promise.race([
          manager.settled(summary.id),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, context.config.maxWaitMs); }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        if (ticker) clearInterval(ticker);
      }
      const result = snapshot(summary.id);
      return result.status === "running"
        ? { ...result, note: `Still running after ${context.config.maxWaitMs / 1000}s. Poll get_run with this run_id.` }
        : result;
    }
    return { ...snapshot(summary.id), warnings: report.warnings };
  }

  async function getRun(args: unknown) {
    return snapshot(runId(record(args).run_id));
  }

  async function stopRun(args: unknown) {
    const id = runId(record(args).run_id);
    if (!manager.get(id)) throw new McpToolError("Unknown run_id. Runs are kept in memory until the MCP server stops.");
    const stopping = manager.stop(id);
    // A provider call can take up to its timeout to notice the stop; report back after a bounded wait either way.
    if (stopping) await settledWithin(id, 10_000);
    return { ...snapshot(id), stop_requested: stopping };
  }

  /**
   * Saves a pipeline into the folder. `content` is a .whittle.json file or shared Markdown text (as made by
   * "Copy as text"); it is validated, keys are dropped, and it is stored as canonical JSON.
   */
  async function savePipeline(argsValue: unknown) {
    const args = (argsValue && typeof argsValue === "object" ? argsValue : {}) as Record<string, unknown>;
    if (typeof args.content !== "string" || !args.content.trim() || args.content.length > MAX_FILE_BYTES) throw new McpToolError("content must be the pipeline JSON or shared pipeline text.");
    let parsed: ParsedPipelineFile;
    try { parsed = parsePipelineText(args.content); }
    catch (error) { throw new McpToolError(error instanceof SetupError ? error.message : "The pipeline is invalid."); }
    let text: string;
    try { text = createPipelineFile({ name: parsed.name, input: parsed.input, graph: parsed.graph, description: parsed.description, exampleInput: parsed.exampleInput }, parsed.models, parsed.customBlocks); }
    catch (error) { throw new McpToolError(error instanceof Error ? error.message : "The pipeline could not be saved."); }
    const requested = typeof args.file_name === "string" && args.file_name.trim() ? args.file_name.trim().replace(/\.whittle\.json$/i, "") : parsed.name;
    const fileName = pipelineFileName(requested);
    if (!safeFileName(fileName)) throw new McpToolError("file_name must be a plain file name.");
    const rootReal = await root();
    const target = path.join(/*turbopackIgnore: true*/ rootReal, fileName);
    const existing = await fs.lstat(target).catch(() => undefined);
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) throw new McpToolError(`"${fileName}" exists and is not a regular file.`);
    if (existing && args.overwrite !== true) throw new McpToolError(`"${fileName}" already exists. Pass overwrite: true to replace it, or choose another file_name.`);
    await fs.writeFile(target, `${text}\n`, { encoding: "utf8", flag: existing ? "w" : "wx" })
      .catch(() => { throw new McpToolError("The pipeline file could not be written."); });
    return { saved: true, file: fileName, name: parsed.name, blocks: parsed.graph.nodes.length, models: parsed.models.map((model) => model.name), diagram: pipelineDiagram(planForClaude(parsed)), open_url: openInWhittleUrl(fileName, context.env) };
  }

  /** Returns a pipeline as shareable Markdown (readable steps plus the importable data block) or as JSON. */
  async function getPipeline(argsValue: unknown) {
    const args = (argsValue && typeof argsValue === "object" ? argsValue : {}) as Record<string, unknown>;
    const loaded = await load(args.name);
    const text = createPipelineFile({ name: loaded.pipeline.name, input: loaded.pipeline.input, graph: loaded.pipeline.graph, description: loaded.pipeline.description, exampleInput: loaded.pipeline.exampleInput }, loaded.pipeline.models, loaded.pipeline.customBlocks);
    return { file: loaded.file, format: args.format === "json" ? "json" : "markdown", content: args.format === "json" ? text : createPipelineMarkdown(text) };
  }

  /** Ordered step list for the Run with Claude mode: Claude Code carries the steps out with its own subagents. */
  async function planPipelineForClaude(argsValue: unknown) {
    const loaded = await load(record(argsValue).name);
    const plan = planForClaude(loaded.pipeline);
    return { file: loaded.file, diagram: pipelineDiagram(plan), open_url: openInWhittleUrl(loaded.file, context.env), ...plan };
  }

  /** Stops every running run and waits for them to settle (server shutdown). */
  async function shutdown() {
    const running = manager.list().filter((item) => item.status === "running").map((item) => item.id);
    for (const id of running) manager.stop(id);
    await Promise.all(running.map((id) => settledWithin(id, 10_000)));
  }

  return { listPipelines, validatePipeline: validate, runPipeline: run, startLibraryRun, getRun, stopRun, savePipeline, getPipeline, planPipelineForClaude, shutdown };
}

export type McpHandlers = ReturnType<typeof createMcpHandlers>;
