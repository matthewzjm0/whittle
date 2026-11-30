import type { Complete, CompletionResult, StudioModel, TokenUsage } from "./types";
import { LIMITS, PipelineError } from "./limits";

/**
 * Per-run caps for unattended runs. Every model call in a run (single, orchestrator, worker,
 * assembler, agent loop, delegated) goes through `complete`, so wrapping it enforces the caps
 * for the whole run. Caps are checked before each call and after each reported usage.
 */
export type RunBudget = {
  /** Stop once the run's cost in USD reaches this. Needs provider-reported cost or configured per-token prices. */
  maxCostUsd?: number;
  /** Stop before making more than this many model calls. Never above LIMITS.pipelineModelCalls. */
  maxModelCalls?: number;
  /** Stop the run after this many milliseconds of wall-clock time. */
  maxDurationMs?: number;
};

export const BUDGET_LIMITS = {
  maxCostUsd: 10_000,
  maxDurationMs: 7 * 24 * 60 * 60 * 1000,
} as const;

export type BudgetSpend = { cost: number; costKnown: boolean; modelCalls: number; elapsedMs: number };

export type BudgetedRun = {
  complete: Complete;
  /** Aborts when the run's own signal aborts or a cap stops the run. */
  signal: AbortSignal;
  spent(): BudgetSpend;
  /** The cap that stopped the run, if any; use it to replace the runner's generic "cancelled" error. */
  stopReason(): PipelineError | undefined;
  dispose(): void;
};

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function validateRunBudget(value: unknown): RunBudget {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PipelineError("request");
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !["maxCostUsd", "maxModelCalls", "maxDurationMs"].includes(key))) throw new PipelineError("request");
  const { maxCostUsd, maxModelCalls, maxDurationMs } = record;
  if (maxCostUsd !== undefined && !(isFiniteNonNegative(maxCostUsd) && maxCostUsd > 0 && maxCostUsd <= BUDGET_LIMITS.maxCostUsd)) throw new PipelineError("request");
  if (maxModelCalls !== undefined && !(Number.isInteger(maxModelCalls) && (maxModelCalls as number) >= 1 && (maxModelCalls as number) <= LIMITS.pipelineModelCalls)) throw new PipelineError("request");
  if (maxDurationMs !== undefined && !(Number.isInteger(maxDurationMs) && (maxDurationMs as number) >= 1000 && (maxDurationMs as number) <= BUDGET_LIMITS.maxDurationMs)) throw new PipelineError("request");
  return {
    ...(maxCostUsd === undefined ? {} : { maxCostUsd: maxCostUsd as number }),
    ...(maxModelCalls === undefined ? {} : { maxModelCalls: maxModelCalls as number }),
    ...(maxDurationMs === undefined ? {} : { maxDurationMs: maxDurationMs as number }),
  };
}

/** Cost of one call: provider-reported when present, otherwise estimated from the model's configured per-million prices. */
export function callCost(model: StudioModel, usage: TokenUsage | undefined): number | undefined {
  if (!usage) return undefined;
  if (isFiniteNonNegative(usage.cost)) return usage.cost;
  if (model.inputCostPerMillion === undefined && model.outputCostPerMillion === undefined) return undefined;
  return (usage.input * (model.inputCostPerMillion ?? 0) + usage.output * (model.outputCostPerMillion ?? 0)) / 1_000_000;
}

/**
 * `initial` carries spend from before a resume (a run continued after a server restart), so the
 * caps cover the whole run: its calls, cost and elapsed time count toward the same limits.
 */
export function withRunBudget(complete: Complete, budget: RunBudget, parent?: AbortSignal, now: () => number = Date.now, initial?: BudgetSpend): BudgetedRun {
  const controller = new AbortController();
  const priorElapsed = initial?.elapsedMs ?? 0;
  const started = now() - priorElapsed;
  let cost = initial?.cost ?? 0;
  let costKnown = initial?.costKnown ?? true;
  let modelCalls = initial?.modelCalls ?? 0;
  let reason: PipelineError | undefined;
  const stop = (error: PipelineError) => {
    if (!reason) reason = error;
    controller.abort();
  };
  const onParentAbort = () => controller.abort();
  if (parent?.aborted) controller.abort();
  parent?.addEventListener("abort", onParentAbort, { once: true });
  const timer = budget.maxDurationMs === undefined ? undefined
    : setTimeout(() => stop(new PipelineError("budgetTime")), Math.max(0, budget.maxDurationMs - priorElapsed));
  // Long timers must not keep a CLI process alive after its run settles.
  (timer as { unref?: () => void } | undefined)?.unref?.();

  const check = () => {
    if (reason) throw reason;
    if (budget.maxDurationMs !== undefined && now() - started >= budget.maxDurationMs) { stop(new PipelineError("budgetTime")); throw reason!; }
    if (budget.maxModelCalls !== undefined && modelCalls >= budget.maxModelCalls) { stop(new PipelineError("budgetCalls")); throw reason!; }
    if (budget.maxCostUsd !== undefined && cost >= budget.maxCostUsd) { stop(new PipelineError("budgetCost")); throw reason!; }
  };

  const budgeted: Complete = async (model, messages, maxOutputTokens, signal, effort, tools) => {
    check();
    modelCalls++;
    let result: CompletionResult;
    try {
      result = await complete(model, messages, maxOutputTokens, signal, effort, tools);
    } catch (error) {
      if (reason) throw reason;
      throw error;
    }
    const spentNow = callCost(model, result.usage);
    if (spentNow === undefined) {
      costKnown = false;
      // An unattended run with a cost cap must not continue blind.
      if (budget.maxCostUsd !== undefined) { stop(new PipelineError("budgetUnknownCost", model.name.replace(/[^a-z0-9.-]/gi, "-").slice(0, 60))); throw reason!; }
    } else {
      cost += spentNow;
    }
    if (budget.maxCostUsd !== undefined && cost >= budget.maxCostUsd) {
      // The reply is already paid for; let it through and stop before the next call.
      reason ??= new PipelineError("budgetCost");
    }
    return result;
  };

  return {
    complete: budgeted,
    signal: controller.signal,
    spent: () => ({ cost, costKnown, modelCalls, elapsedMs: now() - started }),
    stopReason: () => reason,
    dispose: () => {
      if (timer) clearTimeout(timer);
      parent?.removeEventListener("abort", onParentAbort);
    },
  };
}
