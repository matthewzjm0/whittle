// `whittle run` and `whittle validate`, written against injected I/O so tests can drive them with
// a fake model adapter. Process wiring (signals, real streams, network adapters) is in whittle.ts.
import { promises as fs } from "node:fs";
import path from "node:path";
import { LIMITS } from "../lib/pipeline/limits";
import type { AgentTools, Complete, CustomHttp, PipelineEvent, TokenUsage } from "../lib/pipeline/types";
import type { RunArgs, ValidateArgs } from "./args";
import { createAgentTools, loadPipelineFile, SetupError, startRun, validatePipeline } from "./engine";
import type { ParsedPipelineFile, RunResult } from "./engine";
import type { Env } from "./keys";

export const EXIT = { ok: 0, failed: 1, usage: 2, stopped: 3, interrupted: 130 } as const;

export type CommandIo = {
  env: Env;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Piped standard input, or undefined when nothing is piped. */
  readStdin: () => Promise<string | undefined>;
  cwd: string;
};

export type RunDeps = CommandIo & {
  complete: Complete;
  customHttp?: CustomHttp;
  /** Aborted by Ctrl+C. */
  signal?: AbortSignal;
  /** Override for tests; defaults to workspace tools in the chosen folder. */
  createAgentTools?: (root: string) => Promise<AgentTools>;
  now?: () => number;
};

function formatCost(cost: number): string {
  return cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`;
}

function formatTokens(usage: TokenUsage | undefined): string {
  if (!usage) return "";
  const parts = [`${usage.input + usage.output} tokens`];
  if (usage.cost !== undefined) parts.push(formatCost(usage.cost));
  return ` (${parts.join(", ")})`;
}

export function truthy(value: string | undefined): boolean {
  return value !== undefined && ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

async function readInput(args: RunArgs, pipeline: ParsedPipelineFile, io: CommandIo): Promise<string> {
  if (args.input !== undefined) return args.input;
  if (args.inputFile !== undefined) {
    if (args.inputFile === "-") return (await io.readStdin()) ?? "";
    try {
      const file = path.resolve(io.cwd, args.inputFile);
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > LIMITS.inputChars * 4) throw new SetupError("too large");
      return await fs.readFile(file, "utf8");
    } catch {
      throw new SetupError(`Cannot read input file ${path.basename(args.inputFile)} (missing, not a file, or too large).`);
    }
  }
  const piped = await io.readStdin();
  return piped !== undefined && piped.length ? piped : pipeline.input;
}

function progress(pipeline: ParsedPipelineFile, io: CommandIo) {
  const labels = new Map(pipeline.graph.nodes.map((node) => [node.id, node.label || node.type]));
  const label = (event: PipelineEvent) => labels.get(event.nodeId ?? "") ?? event.nodeId ?? "block";
  return (event: PipelineEvent) => {
    if (event.type === "node-start") io.stderr(`[whittle] > ${label(event)}\n`);
    else if (event.type === "node-complete") io.stderr(`[whittle]   done: ${label(event)}${formatTokens(event.usage)}\n`);
    else if (event.type === "node-iteration") io.stderr(`[whittle]   ${label(event)}: step ${event.iteration ?? "?"}${event.tool ? ` (${event.tool})` : ""}\n`);
  };
}

function summary(result: RunResult): string {
  const { spent } = result;
  const cost = spent.modelCalls === 0 ? "" : spent.costKnown ? `, cost ${formatCost(spent.cost)}` : ", cost unknown";
  return `${result.status} in ${(spent.elapsedMs / 1000).toFixed(1)}s, ${spent.modelCalls} model call${spent.modelCalls === 1 ? "" : "s"}${cost}`;
}

export async function runCommand(args: RunArgs, deps: RunDeps): Promise<number> {
  let pipeline: ParsedPipelineFile;
  let input: string;
  let agentTools: AgentTools | undefined;
  try {
    pipeline = await loadPipelineFile(path.resolve(deps.cwd, args.file));
    input = await readInput(args, pipeline, deps);
    if (args.allowAgentTools) {
      const configured = deps.env.PIPELINE_WORKSPACE;
      const root = path.resolve(deps.cwd, args.workspace ?? (configured && configured.trim() ? configured : ".pipeline-workspace"));
      agentTools = await (deps.createAgentTools ?? createAgentTools)(root);
      deps.stderr(`[whittle] agent file tools enabled in ${root}\n`);
    }
  } catch (error) {
    deps.stderr(`whittle: ${error instanceof SetupError ? error.message : "Setup failed."}\n`);
    return EXIT.failed;
  }

  const report = validatePipeline(pipeline, deps.env, { agentToolsEnabled: !!agentTools });
  for (const warning of report.warnings) deps.stderr(`[whittle] warning: ${warning}\n`);
  if (!args.json) deps.stderr(`[whittle] running "${report.name}"\n`);

  const onProgress = progress(pipeline, deps);
  const started = startRun({
    pipeline, env: deps.env, input,
    budget: {
      ...(args.maxCostUsd === undefined ? {} : { maxCostUsd: args.maxCostUsd }),
      ...(args.maxModelCalls === undefined ? {} : { maxModelCalls: args.maxModelCalls }),
      ...(args.maxDurationMs === undefined ? {} : { maxDurationMs: args.maxDurationMs }),
    },
    ...(args.maxOutputTokens === undefined ? {} : { maxOutputTokens: args.maxOutputTokens }),
    complete: deps.complete,
    ...(deps.customHttp ? { customHttp: deps.customHttp } : {}),
    ...(agentTools ? { agentTools } : {}),
    ...(deps.signal ? { signal: deps.signal } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    onEvent: (event) => {
      if (args.json) deps.stdout(`${JSON.stringify(event)}\n`);
      else onProgress(event);
    },
  });
  const result = await started.result;

  if (args.json) {
    deps.stdout(`${JSON.stringify({ type: "summary", status: result.status, ...(result.error ? { error: result.error } : {}), ...result.spent })}\n`);
  } else if (result.status === "completed") {
    const output = result.output ?? "";
    deps.stdout(output.endsWith("\n") ? output : `${output}\n`);
  }
  if (result.status !== "completed") deps.stderr(`whittle: ${result.error}\n`);
  deps.stderr(`[whittle] ${summary(result)}\n`);
  if (result.status === "completed") return EXIT.ok;
  if (result.status === "stopped") return deps.signal?.aborted ? EXIT.interrupted : EXIT.stopped;
  return EXIT.failed;
}

export async function validateCommand(args: ValidateArgs, io: CommandIo): Promise<number> {
  let pipeline: ParsedPipelineFile;
  try { pipeline = await loadPipelineFile(path.resolve(io.cwd, args.file)); }
  catch (error) {
    const message = error instanceof SetupError ? error.message : "The pipeline file is invalid.";
    if (args.json) io.stdout(`${JSON.stringify({ ok: false, errors: [message], warnings: [] })}\n`);
    else io.stderr(`whittle: ${message}\n`);
    return EXIT.failed;
  }
  const report = validatePipeline(pipeline, io.env, { agentToolsEnabled: truthy(io.env.WHITTLE_ALLOW_AGENT_TOOLS) });
  if (args.json) {
    io.stdout(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? EXIT.ok : EXIT.failed;
  }
  const lines = [
    `${report.ok ? "OK" : "INVALID"}: "${report.name}" (${report.blocks} blocks, ${report.models.length} model${report.models.length === 1 ? "" : "s"})`,
    ...report.errors.map((error) => `  error: ${error}`),
    ...report.models.map((model) => `  model ${model.name} [${model.model} @ ${model.host}]: ${model.keyAvailable ? `key ${model.keyVariable ?? "not needed (local)"}` : "no key"}`),
    ...report.keys.blocks.map((block) => `  http block ${block.name}: ${block.variable ? `key ${block.variable}` : `no key (optional, ${block.candidate})`}`),
    ...report.warnings.map((warning) => `  warning: ${warning}`),
  ];
  io.stdout(`${lines.join("\n")}\n`);
  return report.ok ? EXIT.ok : EXIT.failed;
}
