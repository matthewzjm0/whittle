import assert from "node:assert/strict";
import type { Complete, StudioModel } from "../lib/pipeline/types";
import { callCost, validateRunBudget, withRunBudget } from "../lib/pipeline/budget";
import { PipelineError } from "../lib/pipeline/limits";
import { runPipeline } from "../lib/pipeline/runner";
import type { PipelineGraph } from "../lib/pipeline/types";

const model: StudioModel = { id: "m", name: "m", model: "m", baseUrl: "https://example.com/v1", contextWindow: 32_000 };
const priced: StudioModel = { ...model, inputCostPerMillion: 1, outputCostPerMillion: 2 };
const reply = (cost?: number): Complete => async () => ({ text: "ok", usage: { input: 1000, output: 500, ...(cost === undefined ? {} : { cost }) } });
const call = (run: ReturnType<typeof withRunBudget>, m = model) => run.complete(m, [{ role: "user", content: "hi" }], 16, run.signal);
const code = (error: unknown) => error instanceof PipelineError ? error.code : String(error);

// Start -> A -> B -> C -> Output, three model calls.
const chain: PipelineGraph = {
  nodes: [
    { id: "s", type: "start", x: 0, y: 0, label: "Start" },
    ...["a", "b", "c"].map((id, i) => ({ id, type: "model" as const, x: 100 * (i + 1), y: 0, label: id, modelId: "m" })),
    { id: "o", type: "output", x: 500, y: 0, label: "Output" },
  ],
  edges: [["s", "a"], ["a", "b"], ["b", "c"], ["c", "o"]].map(([from, to], i) => ({ id: `e${i}`, from, to, port: "out" as const })),
};

export function registerBudgetTests(test: (name: string, run: () => void | Promise<void>) => void) {
  test("run budget validation accepts known caps and rejects bad values", () => {
    assert.deepEqual(validateRunBudget(undefined), {});
    assert.deepEqual(validateRunBudget({ maxCostUsd: 1.5, maxModelCalls: 10, maxDurationMs: 60_000 }), { maxCostUsd: 1.5, maxModelCalls: 10, maxDurationMs: 60_000 });
    for (const bad of [{ maxCostUsd: 0 }, { maxCostUsd: -1 }, { maxModelCalls: 0 }, { maxModelCalls: 1.5 }, { maxModelCalls: 9999 }, { maxDurationMs: 10 }, { other: 1 }, [], "x"]) {
      assert.throws(() => validateRunBudget(bad), PipelineError, JSON.stringify(bad));
    }
  });

  test("call cost prefers provider cost and falls back to configured prices", () => {
    assert.equal(callCost(model, { input: 1, output: 1, cost: 0.25 }), 0.25);
    assert.equal(callCost(priced, { input: 1_000_000, output: 500_000 }), 2);
    assert.equal(callCost(model, { input: 1, output: 1 }), undefined);
    assert.equal(callCost(model, undefined), undefined);
  });

  test("model-call cap stops before the call that would exceed it", async () => {
    const run = withRunBudget(reply(0.01), { maxModelCalls: 2 });
    await call(run); await call(run);
    await assert.rejects(call(run), (error) => code(error) === "budgetCalls");
    assert.equal(run.spent().modelCalls, 2);
    assert.ok(run.signal.aborted);
    run.dispose();
  });

  test("cost cap lets the paid reply through and stops the next call", async () => {
    const run = withRunBudget(reply(0.6), { maxCostUsd: 1 });
    await call(run);
    await call(run);
    assert.equal(code(run.stopReason()), "budgetCost");
    await assert.rejects(call(run), (error) => code(error) === "budgetCost");
    assert.equal(run.spent().cost, 1.2);
    run.dispose();
  });

  test("cost cap fails closed when cost is unknown, but unknown cost is fine without a cap", async () => {
    const capped = withRunBudget(reply(), { maxCostUsd: 5 });
    await assert.rejects(call(capped), (error) => code(error) === "budgetUnknownCost");
    capped.dispose();
    const pricedRun = withRunBudget(reply(), { maxCostUsd: 5 });
    await call(pricedRun, priced);
    assert.equal(pricedRun.spent().cost, 0.002);
    pricedRun.dispose();
    const free = withRunBudget(reply(), {});
    await call(free);
    assert.equal(free.spent().costKnown, false);
    free.dispose();
  });

  test("time cap stops the run using the injected clock", async () => {
    let clock = 0;
    const run = withRunBudget(reply(0), { maxDurationMs: 1000 }, undefined, () => clock);
    await call(run);
    clock = 1000;
    await assert.rejects(call(run), (error) => code(error) === "budgetTime");
    run.dispose();
  });

  test("parent abort propagates and budget does not invent a reason", async () => {
    const parent = new AbortController();
    const run = withRunBudget(reply(0), {}, parent.signal);
    parent.abort();
    assert.ok(run.signal.aborted);
    assert.equal(run.stopReason(), undefined);
    run.dispose();
  });

  test("a model-call cap stops a real pipeline run with a clear error", async () => {
    const run = withRunBudget(reply(0.01), { maxModelCalls: 2 });
    const events = [];
    for await (const event of runPipeline({ graph: chain, models: [model], input: "x", maxOutputTokens: 16, complete: run.complete, signal: run.signal })) events.push(event);
    run.dispose();
    const last = events.at(-1)!;
    assert.equal(last.type, "error");
    assert.equal(code(run.stopReason()), "budgetCalls");
    assert.equal(events.filter((event) => event.type === "node-complete").length, 3);
  });
}
