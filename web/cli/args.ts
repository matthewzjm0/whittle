// Pure argument parsing for the headless `whittle` CLI. No I/O here so it can be unit tested.
import { BUDGET_LIMITS } from "../lib/pipeline/budget";
import { LIMITS } from "../lib/pipeline/limits";

export class UsageError extends Error {}

export type RunArgs = {
  command: "run";
  file: string;
  input?: string;
  inputFile?: string;
  maxCostUsd?: number;
  maxModelCalls?: number;
  maxDurationMs?: number;
  maxOutputTokens?: number;
  json: boolean;
  allowAgentTools: boolean;
  workspace?: string;
};

export type ValidateArgs = { command: "validate"; file: string; json: boolean };
export type McpArgs = { command: "mcp"; dir?: string };
export type DoctorArgs = { command: "doctor"; envFile?: string; offline: boolean; json: boolean };
export type HelpArgs = { command: "help" };
export type VersionArgs = { command: "version" };
export type CliArgs = RunArgs | ValidateArgs | McpArgs | DoctorArgs | HelpArgs | VersionArgs;

export const USAGE = `Usage:
  whittle run <file.whittle.json> [options]
  whittle validate <file.whittle.json> [--json]
  whittle mcp [--dir DIR]
  whittle doctor [--env-file PATH] [--offline] [--json]   check this machine's setup

Run options:
  --input TEXT            Pipeline input (default: piped stdin, else the input saved in the file)
  --input-file PATH       Read the input from a file ("-" reads stdin)
  --max-cost USD          Stop once the run has cost this much (needs models with cost data)
  --max-calls N           Stop before making more than N model calls (max ${LIMITS.pipelineModelCalls})
  --max-time DURATION     Stop after this long, e.g. 90s, 30m, 2h, 1h30m
  --max-output-tokens N   Output token cap per model call (default: min(4096, half the smallest context window))
  --json                  Stream NDJSON events to stdout instead of the final output
  --allow-agent-tools     Give blocks that use file tools (Agent blocks, Model blocks with tools.files)
                          the workspace folder (off by default)
  --workspace DIR         Agent workspace folder (default: PIPELINE_WORKSPACE or ./.pipeline-workspace)

API keys are read from the environment only. See docs/cli-and-mcp.md.`;

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * Parses a duration such as "45s", "30m", "2h", "1h30m" or "1d". A bare number means seconds.
 * Returns milliseconds; throws UsageError for anything else.
 */
export function parseDuration(text: string): number {
  const value = text.trim().toLowerCase();
  if (/^\d+(?:\.\d+)?$/.test(value)) return Math.round(Number(value) * 1000);
  const parts = [...value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)];
  if (!value || !parts.length || parts.map((part) => part[0]).join("") !== value) {
    throw new UsageError(`Invalid duration "${text}". Use forms like 90s, 30m, 2h or 1h30m.`);
  }
  return Math.round(parts.reduce((total, part) => total + Number(part[1]) * UNITS[part[2]], 0));
}

function positiveNumber(flag: string, raw: string, max: number): number {
  const value = Number(raw);
  if (!/^\d+(?:\.\d+)?$/.test(raw.trim()) || !Number.isFinite(value) || value <= 0 || value > max) {
    throw new UsageError(`${flag} must be a number greater than 0 and at most ${max}.`);
  }
  return value;
}

function positiveInteger(flag: string, raw: string, max: number): number {
  if (!/^\d+$/.test(raw.trim()) || Number(raw) < 1 || Number(raw) > max) throw new UsageError(`${flag} must be a whole number from 1 to ${max}.`);
  return Number(raw);
}

export function durationBudget(flag: string, raw: string): number {
  const ms = parseDuration(raw);
  if (ms < 1000 || ms > BUDGET_LIMITS.maxDurationMs) throw new UsageError(`${flag} must be between 1s and 7d.`);
  return ms;
}

/** Splits argv into flags (with values) and positionals. Supports `--flag value` and `--flag=value`. */
function scan(argv: string[], valued: ReadonlySet<string>, booleans: ReadonlySet<string>) {
  const flags = new Map<string, string>();
  const switches = new Set<string>();
  const positionals: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--") { positionals.push(...argv.slice(index + 1)); break; }
    if (!arg.startsWith("--") || arg === "-") { positionals.push(arg); continue; }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (booleans.has(name)) {
      if (eq !== -1) throw new UsageError(`${name} does not take a value.`);
      switches.add(name);
      continue;
    }
    if (!valued.has(name)) throw new UsageError(`Unknown option ${name}.`);
    if (flags.has(name)) throw new UsageError(`${name} was given more than once.`);
    let value: string | undefined;
    if (eq !== -1) value = arg.slice(eq + 1);
    else {
      value = argv[index + 1];
      index++;
    }
    if (value === undefined) throw new UsageError(`${name} needs a value.`);
    flags.set(name, value);
  }
  return { flags, switches, positionals };
}

export function parseArgs(argv: string[]): CliArgs {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help" || command === "--help" || command === "-h") return { command: "help" };
  if (command === "--version" || command === "version") return { command: "version" };

  if (command === "run") {
    const { flags, switches, positionals } = scan(rest,
      new Set(["--input", "--input-file", "--max-cost", "--max-calls", "--max-time", "--max-output-tokens", "--workspace"]),
      new Set(["--json", "--allow-agent-tools"]));
    if (positionals.length !== 1) throw new UsageError("whittle run needs exactly one pipeline file.");
    if (flags.has("--input") && flags.has("--input-file")) throw new UsageError("Use either --input or --input-file, not both.");
    if (flags.has("--workspace") && !switches.has("--allow-agent-tools")) throw new UsageError("--workspace only applies with --allow-agent-tools.");
    const args: RunArgs = { command: "run", file: positionals[0], json: switches.has("--json"), allowAgentTools: switches.has("--allow-agent-tools") };
    const value = (flag: string) => flags.get(flag);
    if (value("--input") !== undefined) args.input = value("--input");
    if (value("--input-file") !== undefined) args.inputFile = value("--input-file");
    if (value("--max-cost") !== undefined) args.maxCostUsd = positiveNumber("--max-cost", value("--max-cost")!, BUDGET_LIMITS.maxCostUsd);
    if (value("--max-calls") !== undefined) args.maxModelCalls = positiveInteger("--max-calls", value("--max-calls")!, LIMITS.pipelineModelCalls);
    if (value("--max-time") !== undefined) args.maxDurationMs = durationBudget("--max-time", value("--max-time")!);
    if (value("--max-output-tokens") !== undefined) args.maxOutputTokens = positiveInteger("--max-output-tokens", value("--max-output-tokens")!, LIMITS.outputTokens);
    if (value("--workspace") !== undefined) {
      if (!value("--workspace")!.trim()) throw new UsageError("--workspace needs a folder.");
      args.workspace = value("--workspace");
    }
    return args;
  }

  if (command === "validate") {
    const { switches, positionals } = scan(rest, new Set(), new Set(["--json"]));
    if (positionals.length !== 1) throw new UsageError("whittle validate needs exactly one pipeline file.");
    return { command: "validate", file: positionals[0], json: switches.has("--json") };
  }

  if (command === "mcp") {
    const { flags, positionals } = scan(rest, new Set(["--dir"]), new Set());
    if (positionals.length) throw new UsageError("whittle mcp takes no positional arguments; use --dir.");
    return { command: "mcp", ...(flags.has("--dir") ? { dir: flags.get("--dir")! } : {}) };
  }

  if (command === "doctor") {
    const { flags, switches, positionals } = scan(rest, new Set(["--env-file"]), new Set(["--offline", "--json"]));
    if (positionals.length) throw new UsageError("whittle doctor takes no positional arguments.");
    return { command: "doctor", ...(flags.has("--env-file") ? { envFile: flags.get("--env-file")! } : {}), offline: switches.has("--offline"), json: switches.has("--json") };
  }

  throw new UsageError(`Unknown command "${command}".`);
}
