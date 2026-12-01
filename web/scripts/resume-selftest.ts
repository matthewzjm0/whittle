import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Complete, CustomHttp, PipelineEvent, PipelineGraph, PipelineNode, StudioModel } from "../lib/pipeline/types";
import { runPipeline } from "../lib/pipeline/runner";
import { CHECKPOINT_VERSION, decodeCheckpoint } from "../lib/pipeline/checkpoint";
import type { RunCheckpoint } from "../lib/pipeline/checkpoint";
import { RunManager, runRequestHash } from "../lib/pipeline/jobs";
import type { RunStartRequest } from "../lib/pipeline/jobs";
import { handleRunRequest } from "../lib/pipeline/http";
import { LIMITS, PipelineError } from "../lib/pipeline/limits";
import { withRunBudget } from "../lib/pipeline/budget";

const KEY = "test-resume-key-value-456";
const model: StudioModel = { id: "m", name: "Fixture", model: "fixture", baseUrl: "https://example.com/v1", contextWindow: 32_000, apiKey: KEY };
const node = (id: string, type: PipelineNode["type"], fields: Partial<PipelineNode> = {}): PipelineNode => ({ id, label: id, type, x: 0, y: 0, ...fields });
const edge = (from: string, to: string, port: "out" | "pass" | "fail" = "out", id = `${from}-${to}-${port}`) => ({ id, from, to, port });

/**
 * Exercises every piece of scheduler state: a variable, an orchestrator whose workers run as
 * precomputed branches, an assembler join, a Check retry loop (back edge plus failure counts), a
 * plain fan-out and an Output join over two branches.
 */
const graph: PipelineGraph = {
  nodes: [
    node("s", "start"),
    node("v", "variable", { variable: "topic" }),
    node("lead", "model", { modelId: "m", modelMode: "orchestrator", prompt: "Plan {{topic}}." }),
    node("w1", "model", { modelId: "m", modelMode: "worker" }),
    node("w2", "model", { modelId: "m", modelMode: "worker" }),
    node("merge", "model", { modelId: "m", modelMode: "assembler" }),
    node("check", "check", { checkOperator: "contains", value: "okok" }),
    node("fix", "model", { modelId: "m", prompt: "Revise." }),
    node("p1", "model", { modelId: "m", prompt: "Angle one." }),
    node("p2", "model", { modelId: "m", prompt: "Angle two." }),
    node("o", "output", { label: "Final" }),
  ],
  edges: [
    edge("s", "v"), edge("v", "lead"), edge("lead", "w1"), edge("lead", "w2"), edge("w1", "merge"), edge("w2", "merge"),
    edge("merge", "check"), edge("check", "fix", "fail"), edge("fix", "check"), edge("check", "p1", "pass"), edge("check", "p2", "pass"),
    edge("p1", "o"), edge("p2", "o"),
  ],
};

/** Deterministic fake model: the reply depends only on the messages, so a resumed run must match. */
function fakeModel(counter = { calls: 0 }): Complete {
  return async (_model, messages) => {
    counter.calls++;
    const system = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
    const last = messages.at(-1)!.content;
    const usage = { input: last.length, output: 3, cost: 0.001 };
    if (system.includes("You are the orchestrator")) {
      return { text: JSON.stringify({ tasks: [{ workerId: "w1", task: "part one" }, { workerId: "w2", task: "part two" }] }), usage };
    }
    if (system.includes("Complete your assigned task")) return { text: `did ${JSON.parse(last).task}`, usage };
    if (system.includes("You are the assembler")) return { text: `merged(${last.length})`, usage };
    if (system.includes("Revise.")) return { text: `${last}ok`, usage };
    if (system.includes("Angle one.")) return { text: `one:${last}`, usage };
    if (system.includes("Angle two.")) return { text: `two:${last}`, usage };
    return { text: `echo:${last}`, usage };
  };
}

async function collect(options: Partial<Parameters<typeof runPipeline>[0]> = {}) {
  const events: PipelineEvent[] = [];
  const checkpoints: RunCheckpoint[] = [];
  for await (const event of runPipeline({
    graph, models: [model], input: "a brief", maxOutputTokens: 64, complete: fakeModel(),
    onCheckpoint: (checkpoint) => checkpoints.push(JSON.parse(JSON.stringify(checkpoint)) as RunCheckpoint), ...options,
  })) events.push(event);
  return { events, checkpoints };
}

const code = (error: unknown) => error instanceof PipelineError ? error.code : String(error);
const noHttp: CustomHttp = async () => { throw new Error("unexpected HTTP call"); };
const linear: PipelineGraph = {
  nodes: [node("s", "start"), node("a", "model", { modelId: "m", prompt: "Write." }), node("b", "model", { modelId: "m", prompt: "Polish." }), node("o", "output")],
  edges: [edge("s", "a"), edge("a", "b"), edge("b", "o")],
};
const request = (extra: Partial<RunStartRequest> = {}): RunStartRequest => ({
  graph: linear, models: [model], input: "seed text", maxOutputTokens: 64, pipelineName: "Resumable", ...extra,
});
const tempDir = () => mkdtempSync(path.join(os.tmpdir(), "whittle-resume-"));
const ID = "44444444-2222-4333-8444-555555555555";

/** A run record as the server leaves it on disk when it dies mid-run, built from a real checkpoint. */
async function crashedRecord(dir: string, extra: Record<string, unknown> = {}) {
  const checkpoints: RunCheckpoint[] = [];
  const events: PipelineEvent[] = [];
  for await (const event of runPipeline({ ...request(), complete: fakeModel(), onCheckpoint: (checkpoint) => checkpoints.push(checkpoint) })) {
    events.push(event);
    // "b" starts after the checkpoint that follows "a"; the server dies during b's model call.
    if (event.type === "node-start" && event.nodeId === "b") break;
  }
  const afterA = checkpoints.at(-1);
  assert.equal(afterA?.totals.modelCalls, 1);
  const record = {
    id: ID, status: "running", pipelineName: "Resumable", createdAt: 1, updatedAt: 2, inputPreview: "seed text", input: "seed text",
    budget: {}, spend: { cost: 0.001, costKnown: true, modelCalls: 1, elapsedMs: 500 }, maxOutputTokens: 64,
    eventCount: events.length, events: events.map((event, index) => ({ ...event, seq: index + 1, at: 1 })), persisted: true,
    checkpoint: afterA, requestHash: runRequestHash(request()), ...extra,
  };
  writeFileSync(path.join(dir, `${ID}.json`), JSON.stringify(record));
  return record;
}

export function registerResumeTests(test: (name: string, run: () => void | Promise<void>) => void) {
  test("resuming from every checkpoint gives the same result as an uninterrupted run", async () => {
    const fullCounter = { calls: 0 };
    const full = await collect({ complete: fakeModel(fullCounter) });
    const final = full.events.at(-1)!;
    assert.equal(final.type, "complete", final.error);
    assert.match(final.output ?? "", /^Branch 1\.2\.1 \(p1\):\none:merged\(\d+\)okok\n\nBranch 1\.2\.2 \(p2\):\ntwo:merged\(\d+\)okok$/);
    assert.ok(full.checkpoints.length >= 10, `expected a checkpoint per block, got ${full.checkpoints.length}`);
    assert.ok(full.checkpoints.some((checkpoint) => checkpoint.branches.some((branch) => branch.precomputed)), "worker results are checkpointed");
    assert.ok(full.checkpoints.some((checkpoint) => checkpoint.joins.length > 0), "join buffers are checkpointed");
    assert.ok(full.checkpoints.some((checkpoint) => checkpoint.checkFailures.length > 0), "check failures are checkpointed");
    assert.ok(!JSON.stringify(full.checkpoints).includes(KEY), "checkpoints carry no keys");
    for (const [index, checkpoint] of full.checkpoints.entries()) {
      const counter = { calls: 0 };
      const resumed = await collect({ resumeFrom: checkpoint, complete: fakeModel(counter), onCheckpoint: undefined });
      assert.deepEqual(resumed.events.at(-1), final, `resume from checkpoint ${index}`);
      assert.equal(counter.calls + checkpoint.totals.modelCalls + checkpoint.branches.filter((branch) => branch.precomputed).length,
        fullCounter.calls, `no completed call re-runs (checkpoint ${index})`);
    }
  });

  test("a tampered or oversized checkpoint is rejected before anything runs", async () => {
    const { checkpoints } = await collect();
    const base = checkpoints[3]!;
    const nodeIds = new Set(graph.nodes.map((item) => item.id));
    assert.doesNotThrow(() => decodeCheckpoint(base, nodeIds));
    // Tampering deliberately writes fields of any shape.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    type Loose = Record<string, any>;
    const clone = () => JSON.parse(JSON.stringify(base)) as Loose;
    const cases: Array<[string, (value: Loose) => void]> = [
      ["version", (value) => { value.version = CHECKPOINT_VERSION + 1; }],
      ["unknown key", (value) => { value.extra = 1; }],
      ["unknown node", (value) => { value.branches[0].nodeId = "ghost"; }],
      ["branch key", (value) => { value.branches[0].model = model; }],
      ["too many branches", (value) => { value.branches = Array.from({ length: LIMITS.executionBranches + 1 }, () => value.branches[0]); }],
      ["executions", (value) => { value.executions = LIMITS.executionSteps + 1; }],
      ["negative cost", (value) => { value.totals.cost = -1; }],
      ["check count", (value) => { value.checkFailures = [["check", LIMITS.checkRetries + 1]]; }],
      ["oversized text", (value) => { value.branches[0].value = "x".repeat(LIMITS.textChars + 1); }],
      ["oversized state", (value) => { value.branches[0].variables = [["a", "x".repeat(LIMITS.textChars)], ["b", "x".repeat(LIMITS.textChars)], ["c", "x"]]; }],
      ["bad variable", (value) => { value.branches[0].variables = [["1bad", "x"]]; }],
      ["bad branch id", (value) => { value.branches[0].branchId = "0.1"; }],
      ["tool calls", (value) => { value.branches[0].precomputed = { text: "x", toolCalls: [{ id: "t", name: "n", arguments: "{}" }] }; }],
      ["flag type", (value) => { value.branches[0].started = "yes"; }],
      ["empty state", (value) => { value.branches = []; value.joins = []; value.terminalOutputs = []; value.terminalOutputChars = 0; }],
    ];
    for (const [name, mutate] of cases) {
      const value = clone();
      mutate(value);
      assert.throws(() => decodeCheckpoint(value, nodeIds), (error) => code(error) === "checkpoint", name);
    }
    assert.throws(() => decodeCheckpoint(null, nodeIds), (error) => code(error) === "checkpoint");
    let calls = 0;
    const bad = clone();
    bad.branches[0].nodeId = "ghost";
    const { events } = await collect({ resumeFrom: bad, complete: async () => { calls++; return { text: "x" }; }, onCheckpoint: undefined });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.type, "error");
    assert.match(events[0]!.error ?? "", /checkpoint/);
    assert.equal(calls, 0);
  });

  test("withRunBudget counts spend from before a resume toward the same caps", async () => {
    const complete: Complete = async () => ({ text: "x", usage: { input: 1, output: 1, cost: 0.5 } });
    const calls = withRunBudget(complete, { maxModelCalls: 2 }, undefined, Date.now, { cost: 0, costKnown: true, modelCalls: 2, elapsedMs: 0 });
    await assert.rejects(calls.complete(model, [], 8, calls.signal), (error) => code(error) === "budgetCalls");
    calls.dispose();
    const cost = withRunBudget(complete, { maxCostUsd: 1 }, undefined, Date.now, { cost: 1, costKnown: true, modelCalls: 1, elapsedMs: 0 });
    await assert.rejects(cost.complete(model, [], 8, cost.signal), (error) => code(error) === "budgetCost");
    cost.dispose();
    let clock = 10_000;
    const time = withRunBudget(complete, { maxDurationMs: 5000 }, undefined, () => clock, { cost: 0, costKnown: true, modelCalls: 0, elapsedMs: 4000 });
    assert.equal(time.spent().elapsedMs, 4000);
    clock += 1000;
    await assert.rejects(time.complete(model, [], 8, time.signal), (error) => code(error) === "budgetTime");
    time.dispose();
  });

  test("a run interrupted by a restart resumes from its checkpoint with the same request", async () => {
    const dir = tempDir();
    const second = tempDir();
    try {
      // A first server makes the first call, then hangs on the second until it is "killed".
      let calls = 0;
      const hang: Complete = async (m, messages, max, signal, effort) => {
        calls++;
        if (calls === 1) return fakeModel()(m, messages, max, signal, effort);
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new PipelineError("cancelled")), { once: true }));
        throw new PipelineError("cancelled");
      };
      const first = new RunManager({ dir, complete: () => hang, customHttp: noHttp });
      const started = await first.start(request({ runId: ID }));
      const file = path.join(dir, `${ID}.json`);
      for (let i = 0; i < 60 && !(existsSync(file) && JSON.parse(readFileSync(file, "utf8")).checkpoint); i++) await new Promise((resolve) => setTimeout(resolve, 100));
      const saved = readFileSync(file, "utf8");
      assert.ok(JSON.parse(saved).checkpoint, "the checkpoint is saved while the run is in progress");
      assert.ok(!saved.includes(KEY), "saved history and checkpoint carry no keys");
      // The process dies here: copy its files as they are into a fresh server's folder.
      copyFileSync(file, path.join(second, `${ID}.json`));
      first.stop(started.id);
      await first.settled(started.id);

      const counter = { calls: 0 };
      const runs = new RunManager({ dir: second, complete: () => fakeModel(counter), customHttp: noHttp });
      await runs.load();
      const interrupted = runs.get(ID)!;
      assert.equal(interrupted.run.status, "interrupted");
      assert.equal(interrupted.run.resumable, true);
      assert.match(interrupted.run.error ?? "", /Resume it/);
      assert.ok(!("checkpoint" in interrupted.run) && !("requestHash" in interrupted.run), "summaries do not expose saved state");
      const seqBefore = interrupted.run.eventCount;

      await assert.rejects(runs.resume(ID, request({ input: "edited" })), (error) => code(error) === "runMismatch");
      await assert.rejects(runs.resume(ID, request({ graph: { ...linear, nodes: linear.nodes.map((item) => item.id === "b" ? { ...item, prompt: "Shorten." } : item) } })),
        (error) => code(error) === "runMismatch");
      assert.equal(runs.get(ID)!.run.status, "interrupted", "a refused resume leaves the run as it was");

      // A rotated key and moved blocks still match: neither changes what the run computes.
      const moved = { ...linear, nodes: linear.nodes.map((item) => ({ ...item, x: item.x + 40 })) };
      const resumed = await runs.resume(ID, request({ graph: moved, models: [{ ...model, apiKey: "rotated-test-key" }] }));
      assert.equal(resumed.status, "running");
      await assert.rejects(runs.resume(ID, request()), (error) => code(error) === "runNotResumable");
      await runs.settled(ID);
      const done = runs.get(ID)!;
      assert.equal(done.run.status, "completed", done.run.error);
      assert.equal(done.run.resumed, 1);
      assert.equal(done.run.resumable, false);
      assert.equal(counter.calls, 1, "only the block after the checkpoint runs again");
      assert.equal(done.run.spend.modelCalls, 2, "spend before the restart is carried over");

      const uninterrupted: PipelineEvent[] = [];
      for await (const event of runPipeline({ ...request(), complete: fakeModel() })) uninterrupted.push(event);
      assert.equal(done.run.output, uninterrupted.at(-1)!.output);
      const seqs = done.events.map((event) => event.seq);
      assert.deepEqual(seqs, seqs.map((_, index) => index + 1), "event numbering continues without gaps");
      assert.ok(done.events.length > seqBefore);
      const after = readFileSync(path.join(second, `${ID}.json`), "utf8");
      assert.ok(!JSON.parse(after).checkpoint, "a finished run drops its checkpoint");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(second, { recursive: true, force: true });
    }
  });

  test("resumed runs keep their limits, refuse bad saved state, and need a resumable run", async () => {
    const dir = tempDir();
    try {
      await crashedRecord(dir, { budget: { maxModelCalls: 1 } });
      const runs = new RunManager({ dir, complete: () => fakeModel(), customHttp: noHttp });
      await runs.load();
      assert.equal(runs.get(ID)!.run.resumable, true);
      // The resent request asks for a higher cap; the run's own cap still applies.
      await runs.resume(ID, request({ budget: { maxModelCalls: 10 } }));
      await runs.settled(ID);
      const capped = runs.get(ID)!.run;
      assert.equal(capped.status, "failed");
      assert.equal(capped.stoppedBy, "budget");
      assert.match(capped.error ?? "", /model-call limit/);
      assert.equal(capped.spend.modelCalls, 1);
      await assert.rejects(runs.resume(ID, request()), (error) => code(error) === "runNotResumable");
      await assert.rejects(runs.resume("55555555-2222-4333-8444-555555555555", request()), (error) => code(error) === "runMissing");
    } finally { rmSync(dir, { recursive: true, force: true }); }

    const tampered = tempDir();
    try {
      const record = await crashedRecord(tampered);
      writeFileSync(path.join(tampered, `${ID}.json`), JSON.stringify({ ...record, checkpoint: { ...record.checkpoint, branches: [{ nodeId: "ghost" }] } }));
      const runs = new RunManager({ dir: tampered, complete: () => fakeModel(), customHttp: noHttp });
      await runs.load();
      await assert.rejects(runs.resume(ID, request()), (error) => code(error) === "checkpoint");
      assert.equal(runs.get(ID)!.run.status, "interrupted");
    } finally { rmSync(tampered, { recursive: true, force: true }); }

    const old = tempDir();
    try {
      // History written before checkpoints existed comes back interrupted but not resumable.
      const record = await crashedRecord(old);
      const legacy: Record<string, unknown> = { ...record };
      delete legacy.checkpoint;
      delete legacy.requestHash;
      writeFileSync(path.join(old, `${ID}.json`), JSON.stringify(legacy));
      const runs = new RunManager({ dir: old, complete: () => fakeModel(), customHttp: noHttp });
      await runs.load();
      const run = runs.get(ID)!.run;
      assert.equal(run.status, "interrupted");
      assert.equal(run.resumable, false);
      assert.match(run.error ?? "", /from the beginning/);
      await assert.rejects(runs.resume(ID, request()), (error) => code(error) === "runNotResumable");
    } finally { rmSync(old, { recursive: true, force: true }); }
  });

  test("run-resume API validates the body like run-start and needs a run ID", async () => {
    const dir = tempDir();
    try {
      await crashedRecord(dir);
      const runs = new RunManager({ dir, complete: () => fakeModel(), customHttp: noHttp });
      const body = { mode: "run-resume", graph: linear, models: [model], input: "seed text", maxOutputTokens: 64, pipelineName: "Resumable" };
      await assert.rejects(handleRunRequest(body, runs), (error) => code(error) === "request");
      await assert.rejects(handleRunRequest({ ...body, runId: "../x" }, runs), (error) => code(error) === "request");
      await assert.rejects(handleRunRequest({ ...body, runId: ID, extra: true }, runs), (error) => code(error) === "request");
      await assert.rejects(handleRunRequest({ ...body, runId: ID, maxOutputTokens: 65 }, runs), (error) => code(error) === "runMismatch");
      const { run } = await handleRunRequest({ ...body, runId: ID }, runs) as { run: { id: string; status: string } };
      assert.equal(run.id, ID);
      assert.equal(run.status, "running");
      await runs.settled(ID);
      assert.equal(runs.get(ID)!.run.status, "completed");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
