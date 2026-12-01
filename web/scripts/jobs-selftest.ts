import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Complete, CustomHttp, CustomHttpRequest, PipelineGraph, StudioModel } from "../lib/pipeline/types";
import { RunManager, validateRunStart } from "../lib/pipeline/jobs";
import type { RunStartRequest } from "../lib/pipeline/jobs";
import { handleRunRequest } from "../lib/pipeline/http";
import { PipelineError } from "../lib/pipeline/limits";

const KEY = "test-model-key-value-123";
const model: StudioModel = { id: "m", name: "m", model: "m", baseUrl: "https://example.com/v1", contextWindow: 32_000, apiKey: KEY };
const graph: PipelineGraph = {
  nodes: [
    { id: "s", type: "start", x: 0, y: 0, label: "Start" },
    { id: "a", type: "model", x: 100, y: 0, label: "Write", modelId: "m", prompt: "Write." },
    { id: "b", type: "model", x: 200, y: 0, label: "Polish", modelId: "m", prompt: "Polish." },
    { id: "o", type: "output", x: 300, y: 0, label: "Output" },
  ],
  edges: [["s", "a"], ["a", "b"], ["b", "o"]].map(([from, to], i) => ({ id: `e${i}`, from, to, port: "out" as const })),
};

const reply = (cost = 0.01): Complete => async (_model, messages) => ({
  text: `done: ${messages.at(-1)?.content.slice(0, 20)}`, usage: { input: 10, output: 5, cost },
});

/** A model call that waits until released or aborted. */
function gate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  const complete: Complete = async (_model, _messages, _max, signal) => {
    await Promise.race([opened, new Promise((_, reject) => signal.addEventListener("abort", () => reject(new PipelineError("cancelled")), { once: true }))]);
    return { text: "late", usage: { input: 1, output: 1, cost: 0 } };
  };
  return { complete, release };
}

const noHttp: CustomHttp = async () => { throw new Error("unexpected HTTP call"); };

function manager(dir: string | null, complete: Complete, extra: Partial<ConstructorParameters<typeof RunManager>[0]> = {}) {
  return new RunManager({ dir, complete: () => complete, customHttp: noHttp, ...extra });
}

function request(extra: Partial<RunStartRequest> = {}): RunStartRequest {
  return { graph, models: [model], input: "seed text", maxOutputTokens: 64, pipelineName: "Brief", ...extra };
}

function tempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "whittle-runs-"));
}

export function registerJobsTests(test: (name: string, run: () => void | Promise<void>) => void) {
  test("background run completes, records events and saves history without API keys", async () => {
    const dir = tempDir();
    try {
      const runs = manager(dir, reply());
      const started = await runs.start(request());
      assert.equal(started.status, "running");
      await runs.settled(started.id);
      const found = runs.get(started.id)!;
      assert.equal(found.run.status, "completed");
      assert.match(found.run.output ?? "", /^done:/);
      assert.equal(found.run.spend.modelCalls, 2);
      assert.ok(Math.abs(found.run.spend.cost - 0.02) < 1e-9);
      assert.equal(found.events.at(-1)?.type, "complete");
      assert.deepEqual(found.events.map((event) => event.seq), found.events.map((_, i) => i + 1));
      assert.equal(runs.get(started.id, found.events.length - 1)!.events.length, 1);
      const saved = readFileSync(path.join(dir, `${started.id}.json`), "utf8");
      assert.ok(!saved.includes(KEY) && !saved.includes("apiKey"));
      assert.equal(JSON.parse(saved).status, "completed");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("stopping a background run marks it stopped, not failed", async () => {
    const { complete } = gate();
    const runs = manager(null, complete);
    const started = await runs.start(request());
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(runs.stop(started.id), true);
    await runs.settled(started.id);
    const run = runs.get(started.id)!.run;
    assert.equal(run.status, "stopped");
    assert.equal(run.stoppedBy, "user");
    assert.match(run.error ?? "", /Stopped by user/);
    assert.equal(runs.stop(started.id), false);
  });

  test("a budget cap fails the run with the cap's message", async () => {
    const runs = manager(null, reply());
    const started = await runs.start(request({ budget: { maxModelCalls: 1 } }));
    await runs.settled(started.id);
    const run = runs.get(started.id)!.run;
    assert.equal(run.status, "failed");
    assert.match(run.error ?? "", /model-call limit/);
    assert.equal(run.stoppedBy, "budget");
    assert.equal(run.spend.modelCalls, 1);
  });

  test("runs in progress when the server stopped come back as interrupted", async () => {
    const dir = tempDir();
    try {
      const id = "11111111-2222-4333-8444-555555555555";
      writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
        id, status: "running", pipelineName: "Old", createdAt: 1, updatedAt: 2, inputPreview: "x", input: "x",
        budget: {}, spend: { cost: 0, costKnown: true, modelCalls: 0, elapsedMs: 0 }, eventCount: 0, events: [], persisted: true,
      }));
      writeFileSync(path.join(dir, "not-a-run.json"), "{}");
      writeFileSync(path.join(dir, "22222222-2222-4333-8444-555555555555.json"), "corrupt");
      const runs = manager(dir, reply());
      await runs.load();
      assert.deepEqual(runs.list().map((run) => [run.id, run.status]), [[id, "interrupted"]]);
      assert.equal(JSON.parse(readFileSync(path.join(dir, `${id}.json`), "utf8")).status, "interrupted");
      assert.ok(readdirSync(dir).includes("22222222-2222-4333-8444-555555555555.json"), "unreadable history is left alone");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("concurrent run limit refuses extra runs until one finishes", async () => {
    const { complete, release } = gate();
    const runs = manager(null, complete, { concurrent: 1 });
    const first = await runs.start(request());
    await assert.rejects(runs.start(request()), (error) => error instanceof PipelineError && error.code === "runBusy");
    release();
    await runs.settled(first.id);
    const second = await runs.start(request());
    release();
    await runs.settled(second.id);
    assert.equal(runs.get(second.id)!.run.status, "completed");
  });

  test("webhook gets a summary through the guarded HTTP client and its URL is not saved", async () => {
    const dir = tempDir();
    try {
      const calls: CustomHttpRequest[] = [];
      const http: CustomHttp = async (call) => { calls.push(call); return "ok"; };
      const runs = manager(dir, reply(), { customHttp: http });
      const started = await runs.start(request({ webhookUrl: "https://hooks.example.com/notify/secret-path-token" }));
      await runs.settled(started.id);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].definition.action.kind, "http");
      const payload = JSON.parse(calls[0].value);
      assert.equal(payload.status, "completed");
      assert.equal(payload.runId, started.id);
      assert.ok(!calls[0].value.includes(KEY));
      const run = runs.get(started.id)!.run;
      assert.ok(run.notify?.sentAt);
      const saved = readFileSync(path.join(dir, `${started.id}.json`), "utf8");
      assert.ok(!saved.includes("secret-path-token"));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("failed webhooks are recorded without failing the run", async () => {
    const runs = manager(null, reply(), { customHttp: async () => { throw new PipelineError("customDns"); } });
    const started = await runs.start(request({ webhookUrl: "https://hooks.example.com/x" }));
    await runs.settled(started.id);
    const run = runs.get(started.id)!.run;
    assert.equal(run.status, "completed");
    assert.match(run.notify?.error ?? "", /resolve/);
  });

  test("history is pruned to the retained count and deleting a live run is refused", async () => {
    const dir = tempDir();
    try {
      const runs = manager(dir, reply(), { retained: 2, pruneGraceMs: 0 });
      for (let i = 0; i < 3; i++) await runs.settled((await runs.start(request({ pipelineName: `Run ${i}` }))).id);
      // The third run's own prune skips itself (still live), so the next prune trims to the limit.
      await runs.settled((await runs.start(request({ pipelineName: "Run 3" }))).id);
      assert.ok(runs.list().length <= 3);
      assert.ok(!runs.list().some((run) => run.pipelineName === "Run 0"), "the oldest finished run is pruned first");
      assert.ok(runs.list().some((run) => run.pipelineName === "Run 3"), "the newest run is kept");
      assert.equal(readdirSync(dir).filter((name) => name.endsWith(".json")).length, runs.list().length);
      const { complete, release } = gate();
      const live = manager(null, complete);
      const started = await live.start(request());
      await assert.rejects(live.remove(started.id), (error) => error instanceof PipelineError && error.code === "runActive");
      release();
      await live.settled(started.id);
      assert.equal(await live.remove(started.id), true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a long run that finishes last is not pruned the moment it completes", async () => {
    const dir = tempDir();
    try {
      const { complete: slow, release } = gate();
      const fast = reply();
      // Only the run whose input says "overnight" waits; the others answer immediately.
      const complete: Complete = (model, messages, max, signal, effort, tools) =>
        (messages.some((message) => message.content.includes("overnight")) ? slow : fast)(model, messages, max, signal, effort, tools);
      let clock = 1_000_000;
      const runs = new RunManager({ dir, complete: () => complete, customHttp: noHttp, retained: 2, now: () => clock });
      const long = await runs.start(request({ pipelineName: "Overnight", input: "overnight job" }));
      for (let i = 0; i < 3; i++) {
        const run = await runs.start(request({ pipelineName: `Quick ${i}` }));
        await runs.settled(run.id);
        clock += 60 * 60 * 1000;
      }
      assert.equal(runs.get(long.id)?.run.status, "running");
      release();
      await runs.settled(long.id);
      const found = runs.get(long.id);
      assert.ok(found, "the long run is still retrievable after finishing");
      assert.equal(found!.run.status, "completed");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a large final output survives a restart intact while other event outputs are clipped", async () => {
    const dir = tempDir();
    try {
      const big = "x".repeat(50_000);
      const runs = manager(dir, async () => ({ text: big, usage: { input: 1, output: 1, cost: 0 } }));
      const started = await runs.start(request());
      await runs.settled(started.id);
      const reloaded = manager(dir, reply());
      await reloaded.load();
      const found = reloaded.get(started.id)!;
      assert.equal(found.run.output?.length, big.length);
      const complete = found.events.find((event) => event.type === "complete");
      assert.equal(complete?.output?.length, big.length);
      const nodeComplete = found.events.find((event) => event.type === "node-complete" && event.nodeId === "a");
      assert.ok((nodeComplete?.output?.length ?? 0) < big.length);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("stopping a run that already finished reports false, and client run IDs are honoured once", async () => {
    const runs = manager(null, reply());
    const id = "33333333-2222-4333-8444-555555555555";
    const started = await runs.start(request({ runId: id }));
    assert.equal(started.id, id);
    await runs.settled(id);
    assert.equal(runs.stop(id), false);
    await assert.rejects(runs.start(request({ runId: id })), (error) => error instanceof PipelineError && error.code === "request");
    assert.throws(() => validateRunStart({ mode: "run-start", graph, models: [model], input: "x", maxOutputTokens: 64, pipelineName: "A", runId: "nope" }), PipelineError);
  });

  test("run API validates modes, IDs, budgets and labels", async () => {
    const runs = manager(null, reply());
    const body = { mode: "run-start", graph, models: [model], input: "x", maxOutputTokens: 64, pipelineName: "API" };
    const code = (error: unknown) => error instanceof PipelineError ? error.code : String(error);
    await assert.rejects(handleRunRequest({ ...body, extra: 1 }, runs), (error) => code(error) === "request");
    await assert.rejects(handleRunRequest({ ...body, budget: { maxModelCalls: 0 } }, runs), (error) => code(error) === "request");
    await assert.rejects(handleRunRequest({ ...body, webhookUrl: "http://example.com/hook" }, runs), (error) => code(error) === "endpoint");
    await assert.rejects(handleRunRequest({ mode: "run-status", runId: "../etc/passwd" }, runs), (error) => code(error) === "request");
    await assert.rejects(handleRunRequest({ mode: "run-status", runId: "11111111-2222-4333-8444-555555555555" }, runs), (error) => code(error) === "runMissing");
    await assert.rejects(handleRunRequest({ mode: "run-list", extra: true }, runs), (error) => code(error) === "request");
    const { run } = await handleRunRequest(body, runs) as { run: { id: string } };
    await runs.settled(run.id);
    const status = await handleRunRequest({ mode: "run-status", runId: run.id, after: 0 }, runs) as { run: { status: string }; events: unknown[] };
    assert.equal(status.run.status, "completed");
    assert.ok(status.events.length > 0);
    const listed = await handleRunRequest({ mode: "run-list" }, runs) as { runs: Array<{ id: string }> };
    assert.equal(listed.runs[0].id, run.id);
    assert.ok(!JSON.stringify(listed).includes(KEY));
    assert.deepEqual(await handleRunRequest({ mode: "run-delete", runId: run.id }, runs), { deleted: true });
    assert.throws(() => validateRunStart({ ...body, pipelineName: 5 }), PipelineError);
  });
}
