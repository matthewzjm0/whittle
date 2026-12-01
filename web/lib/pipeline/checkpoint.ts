// Resumable run checkpoints. The runner reports a snapshot of its scheduler state after every
// completed block; a background run saves the latest one so it can continue after a server
// restart. Snapshots hold only text, variables, counters and model replies already received:
// never models, endpoints or API keys. A snapshot read back from disk is untrusted and is
// validated strictly before a run resumes from it.
import type { CompletionResult, TokenUsage } from "./types";
import { LIMITS, PipelineError } from "./limits";
import { validateCompletion } from "./validation";

export const CHECKPOINT_VERSION = 1;

/** Largest serialized checkpoint accepted, in characters. */
export const CHECKPOINT_MAX_CHARS = 16 * 1024 * 1024;

export type Branch = {
  nodeId: string;
  branchId: string;
  value: string;
  variables: Map<string, string>;
  /** Label of the block whose output this branch carries; names the sections of joined inputs. */
  fromLabel: string;
  fromNodeId?: string;
  precomputed?: CompletionResult;
  started?: boolean;
  /** Arriving over a cycle edge: execute immediately instead of waiting at the fan-in join. */
  viaBackEdge?: boolean;
  /** Drained terminal arrival: skip join buffering so late Output merges still run. */
  forceJoin?: boolean;
};

export type JoinArrival = { branchId: string; source?: string; label: string; value: string; variables: Map<string, string> };

export type TerminalOutput = { branchId: string; label: string; output: string };

export type RunTotals = { modelCalls: number; usage?: { input: number; output: number }; usageKnown: boolean; cost: number; costKnown: boolean };

/** Live scheduler state, as the runner holds it. */
export type SchedulerState = {
  executions: number;
  branches: Branch[];
  joins: Map<string, JoinArrival[]>;
  /** The inputs each join last ran with: a retry that re-enters only some of its branches reuses the others. */
  joined?: Map<string, JoinArrival[]>;
  checkFailures: Map<string, number>;
  totals: RunTotals;
  terminalOutputs: TerminalOutput[];
  terminalOutputChars: number;
};

type SerialBranch = Omit<Branch, "variables"> & { variables: Array<[string, string]> };
type SerialArrival = Omit<JoinArrival, "variables"> & { variables: Array<[string, string]> };

/** JSON-serializable scheduler state. Versioned; validate with `decodeCheckpoint` before use. */
export type RunCheckpoint = {
  version: typeof CHECKPOINT_VERSION;
  executions: number;
  branches: SerialBranch[];
  joins: Array<[string, SerialArrival[]]>;
  joined?: Array<[string, SerialArrival[]]>;
  checkFailures: Array<[string, number]>;
  totals: RunTotals;
  terminalOutputs: TerminalOutput[];
  terminalOutputChars: number;
};

const entries = (variables: Map<string, string>): Array<[string, string]> => [...variables];

function serialJoins(joins: Map<string, JoinArrival[]>): Array<[string, SerialArrival[]]> {
  return [...joins].map(([nodeId, arrivals]) => [nodeId, arrivals.map((arrival) => ({
    branchId: arrival.branchId, label: arrival.label, value: arrival.value, variables: entries(arrival.variables),
    ...(arrival.source === undefined ? {} : { source: arrival.source }),
  }))]);
}

/** Deep-copies live state into plain JSON data (later mutations of the live state do not leak in). */
export function encodeCheckpoint(state: SchedulerState): RunCheckpoint {
  return {
    version: CHECKPOINT_VERSION,
    executions: state.executions,
    branches: state.branches.map((branch) => ({
      nodeId: branch.nodeId, branchId: branch.branchId, value: branch.value, variables: entries(branch.variables), fromLabel: branch.fromLabel,
      ...(branch.fromNodeId === undefined ? {} : { fromNodeId: branch.fromNodeId }),
      ...(branch.precomputed ? { precomputed: {
        text: branch.precomputed.text,
        ...(branch.precomputed.usage ? { usage: { ...branch.precomputed.usage } } : {}),
      } } : {}),
      ...(branch.started ? { started: true } : {}),
      ...(branch.viaBackEdge ? { viaBackEdge: true } : {}),
      ...(branch.forceJoin ? { forceJoin: true } : {}),
    })),
    joins: serialJoins(state.joins),
    ...(state.joined?.size ? { joined: serialJoins(state.joined) } : {}),
    checkFailures: [...state.checkFailures],
    totals: { ...state.totals, ...(state.totals.usage ? { usage: { ...state.totals.usage } } : {}) },
    terminalOutputs: state.terminalOutputs.map((item) => ({ ...item })),
    terminalOutputChars: state.terminalOutputChars,
  };
}

const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// Branch ids grow one segment per fan-out (at most one per execution step), each a 1-based edge index.
const BRANCH_ID = /^[1-9][0-9]{0,3}(?:\.[1-9][0-9]{0,3})*$/;
const BRANCH_ID_CHARS = LIMITS.executionSteps * 5;
const LABEL_CHARS = 1024;

function fail(): never {
  throw new PipelineError("checkpoint");
}

function plain(value: unknown, keys: string[], required: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !keys.includes(key)) || required.some((key) => !(key in record))) fail();
  return record;
}

function int(value: unknown, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) fail();
  return value as number;
}

/**
 * Validates an untrusted checkpoint against the graph it is resuming. Every node reference must
 * exist, every count stays within the runner's own LIMITS, and text sizes are bounded so a
 * tampered file cannot smuggle in state the runner would never have produced.
 */
export function decodeCheckpoint(value: unknown, nodeIds: ReadonlySet<string>): SchedulerState {
  let chars = 0;
  const str = (item: unknown, max: number, min = 0): string => {
    if (typeof item !== "string" || item.length < min || item.length > max) fail();
    chars += item.length;
    if (chars > CHECKPOINT_MAX_CHARS) fail();
    return item;
  };
  const node = (item: unknown): string => {
    const id = str(item, 256, 1);
    if (!nodeIds.has(id)) fail();
    return id;
  };
  const vars = (item: unknown): Map<string, string> => {
    // Each block can set its output variables plus, for Set variable blocks, its own variable.
    if (!Array.isArray(item) || item.length > LIMITS.nodes * (LIMITS.variablesPerNode + 1)) fail();
    const map = new Map<string, string>();
    let size = 0;
    for (const pair of item) {
      if (!Array.isArray(pair) || pair.length !== 2) fail();
      const name = str(pair[0], 64, 1);
      if (!VARIABLE.test(name) || map.has(name)) fail();
      const text = str(pair[1], LIMITS.textChars);
      size += text.length;
      if (size > LIMITS.stateChars) fail();
      map.set(name, text);
    }
    return map;
  };
  const branchId = (item: unknown): string => {
    const id = str(item, BRANCH_ID_CHARS, 1);
    if (!BRANCH_ID.test(id)) fail();
    return id;
  };
  const flag = (item: unknown): true | undefined => {
    if (item === undefined) return undefined;
    if (item !== true) fail();
    return true;
  };

  const raw = plain(value, ["version", "executions", "branches", "joins", "joined", "checkFailures", "totals", "terminalOutputs", "terminalOutputChars"],
    ["version", "executions", "branches", "joins", "checkFailures", "totals", "terminalOutputs", "terminalOutputChars"]);
  if (raw.version !== CHECKPOINT_VERSION) fail();
  const executions = int(raw.executions, 1, LIMITS.executionSteps);

  if (!Array.isArray(raw.branches) || raw.branches.length > LIMITS.executionBranches) fail();
  const branches: Branch[] = raw.branches.map((item) => {
    const b = plain(item, ["nodeId", "branchId", "value", "variables", "fromLabel", "fromNodeId", "precomputed", "started", "viaBackEdge", "forceJoin"],
      ["nodeId", "branchId", "value", "variables", "fromLabel"]);
    let precomputed: CompletionResult | undefined;
    if (b.precomputed !== undefined) {
      plain(b.precomputed, ["text", "usage"], ["text"]);
      try { precomputed = validateCompletion(b.precomputed); } catch { fail(); }
      if (precomputed.toolCalls) fail();
      str(precomputed.text, LIMITS.textChars);
    }
    const branch: Branch = {
      nodeId: node(b.nodeId), branchId: branchId(b.branchId), value: str(b.value, LIMITS.textChars),
      variables: vars(b.variables), fromLabel: str(b.fromLabel, LABEL_CHARS),
      ...(b.fromNodeId === undefined ? {} : { fromNodeId: node(b.fromNodeId) }),
      ...(precomputed ? { precomputed } : {}),
      ...(flag(b.started) ? { started: true } : {}),
      ...(flag(b.viaBackEdge) ? { viaBackEdge: true } : {}),
      ...(flag(b.forceJoin) ? { forceJoin: true } : {}),
    };
    return branch;
  });

  const joinList = (list: unknown): Map<string, JoinArrival[]> => {
    if (!Array.isArray(list) || list.length > LIMITS.nodes) fail();
    const result = new Map<string, JoinArrival[]>();
    let arrivalCount = 0;
    for (const item of list) {
      if (!Array.isArray(item) || item.length !== 2 || !Array.isArray(item[1]) || item[1].length < 1) fail();
      const id = node(item[0]);
      if (result.has(id)) fail();
      arrivalCount += item[1].length;
      if (arrivalCount > LIMITS.executionSteps) fail();
      result.set(id, item[1].map((entry: unknown) => {
        const a = plain(entry, ["branchId", "source", "label", "value", "variables"], ["branchId", "label", "value", "variables"]);
        return {
          branchId: branchId(a.branchId), label: str(a.label, LABEL_CHARS), value: str(a.value, LIMITS.textChars), variables: vars(a.variables),
          ...(a.source === undefined ? {} : { source: node(a.source) }),
        };
      }));
    }
    return result;
  };
  const joins = joinList(raw.joins);
  const joined = raw.joined === undefined ? undefined : joinList(raw.joined);

  if (!Array.isArray(raw.checkFailures) || raw.checkFailures.length > LIMITS.nodes) fail();
  const checkFailures = new Map<string, number>();
  for (const item of raw.checkFailures) {
    if (!Array.isArray(item) || item.length !== 2) fail();
    const id = node(item[0]);
    if (checkFailures.has(id)) fail();
    checkFailures.set(id, int(item[1], 1, LIMITS.checkRetries));
  }

  const t = plain(raw.totals, ["modelCalls", "usage", "usageKnown", "cost", "costKnown"], ["modelCalls", "usageKnown", "cost", "costKnown"]);
  if (typeof t.usageKnown !== "boolean" || typeof t.costKnown !== "boolean"
    || typeof t.cost !== "number" || !Number.isFinite(t.cost) || t.cost < 0) fail();
  let usage: TokenUsage | undefined;
  if (t.usage !== undefined) {
    const u = plain(t.usage, ["input", "output"], ["input", "output"]);
    usage = { input: int(u.input, 0, Number.MAX_SAFE_INTEGER), output: int(u.output, 0, Number.MAX_SAFE_INTEGER) };
  }
  const totals: RunTotals = {
    modelCalls: int(t.modelCalls, 0, LIMITS.pipelineModelCalls), usageKnown: t.usageKnown, cost: t.cost, costKnown: t.costKnown,
    ...(usage ? { usage: { input: usage.input, output: usage.output } } : {}),
  };

  if (!Array.isArray(raw.terminalOutputs) || raw.terminalOutputs.length > LIMITS.executionSteps) fail();
  const terminalOutputs: TerminalOutput[] = raw.terminalOutputs.map((item) => {
    const o = plain(item, ["branchId", "label", "output"], ["branchId", "label", "output"]);
    return { branchId: branchId(o.branchId), label: str(o.label, LABEL_CHARS), output: str(o.output, LIMITS.textChars) };
  });
  const terminalOutputChars = int(raw.terminalOutputChars, 0, LIMITS.textChars);
  if (terminalOutputs.length === 0 && terminalOutputChars !== 0) fail();
  if (branches.length === 0 && joins.size === 0 && terminalOutputs.length === 0) fail();

  return { executions, branches, joins, ...(joined?.size ? { joined } : {}), checkFailures, totals, terminalOutputs, terminalOutputChars };
}
