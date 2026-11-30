// Regression tests for the second full review (Nov 30): server, engine, browser app and CLI findings.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PipelineError, safeError } from "../lib/pipeline/limits";
import type { RunStatus } from "../lib/pipeline/jobs";
import { handleScheduleRequest, ScheduleError, Scheduler, validateScheduleInput } from "../lib/server/schedules";
import type { Schedule } from "../lib/server/schedules";
import { McpToolError } from "../cli/mcp/handlers";
import { SetupError } from "../cli/engine";
import { PipelineFileError } from "../components/pipeline/pipeline-file";

type Test = (name: string, run: () => void | Promise<void>) => void;

const HOUR = 3_600_000;
const base = {
  name: "Morning brief", pipeline: "chain.whittle.json", spec: { kind: "daily", time: "07:00" }, timeZone: "UTC",
  budget: { maxModelCalls: 10, maxDurationMs: 60_000 },
};

/** Loads a second, independent copy of a compiled module, as Turbopack's instrumentation layer does. */
function secondCopy<T>(request: string): T {
  const id = require.resolve(request);
  const cached = require.cache[id];
  delete require.cache[id];
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- the test needs a fresh CommonJS copy
  try { return require(id) as T; } finally { if (cached) require.cache[id] = cached; else delete require.cache[id]; }
}

export function registerReviewTwoTests(test: Test) {
  test("review 2: errors from a second copy of a module still match instanceof", () => {
    const limits = secondCopy<typeof import("../lib/pipeline/limits")>("../lib/pipeline/limits");
    assert.notEqual(limits.PipelineError, PipelineError, "really a second copy");
    const foreign = new limits.PipelineError("runMissing");
    assert.ok(foreign instanceof PipelineError);
    assert.equal(safeError(foreign).status, 404, "kept as a 404 instead of becoming a provider error");
    assert.ok(!(new Error("plain") instanceof PipelineError));
    assert.ok(!((null as unknown as object) instanceof PipelineError));
    const schedules = secondCopy<typeof import("../lib/server/schedules")>("../lib/server/schedules");
    assert.ok(new schedules.ScheduleError("x") instanceof ScheduleError);
    const handlers = secondCopy<typeof import("../cli/mcp/handlers")>("../cli/mcp/handlers");
    assert.ok(new handlers.McpToolError("x") instanceof McpToolError);
    assert.ok(!(new SetupError("x") instanceof McpToolError), "brands are distinct");
    const engine = secondCopy<typeof import("../cli/engine")>("../cli/engine");
    assert.ok(new engine.SetupError("x") instanceof SetupError);
    const file = secondCopy<typeof import("../components/pipeline/pipeline-file")>("../components/pipeline/pipeline-file");
    assert.ok(new file.PipelineFileError("x") instanceof PipelineFileError);
  });

  test("review 2: a schedule error from another module copy is still a 400", async () => {
    const schedules = secondCopy<typeof import("../lib/server/schedules")>("../lib/server/schedules");
    const target = { save: async () => { throw new schedules.ScheduleError("Unknown schedule."); } } as unknown as Scheduler;
    const result = await handleScheduleRequest({ mode: "schedule-save", schedule: { ...base, id: "11111111-1111-4111-8111-111111111111" } }, target);
    assert.deepEqual(result, { status: 400, data: { error: "Unknown schedule." } });
  });

  test("review 2: a schedules file that cannot be written never re-fires runs and keeps the timer armed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whittle-review2-"));
    const file = path.join(dir, "schedules.json");
    let now = Date.UTC(2026, 0, 5, 7, 10);
    writeFileSync(file, JSON.stringify({ version: 1, schedules: [{
      ...base, id: "11111111-1111-4111-8111-111111111111", enabled: true, createdAt: now - 48 * HOUR, updatedAt: now - 48 * HOUR,
      nextRunAt: Date.UTC(2026, 0, 5, 7, 0),
    }] }));
    // A directory where the temporary file goes makes every write fail (permissions do not stop root).
    mkdirSync(`${file}.${process.pid}.tmp`);
    const timers: number[] = [];
    const started: Schedule[] = [];
    const status = new Map<string, RunStatus>();
    const scheduler = new Scheduler({
      file, now: () => now, setTimer: (_fn, ms) => { timers.push(ms); return timers.length; }, clearTimer: () => {},
      runStatus: (id) => status.get(id),
      startRun: async (schedule) => { started.push(schedule); const id = `run-${started.length}`; status.set(id, "completed"); return id; },
    });
    const errors = console.error;
    console.error = () => {};
    try {
      await scheduler.start();
      assert.equal(started.length, 1, "the missed firing ran once");
      assert.ok(timers.length >= 1, "timer armed despite the failed write");
      // Every API request calls start() again; it must not re-read the stale file and fire again.
      await scheduler.start();
      await scheduler.list();
      assert.equal(started.length, 1);
      const listed = await handleScheduleRequest({ mode: "schedule-list" }, scheduler);
      assert.match((listed.data as { warning?: string }).warning ?? "", /cannot be written/);
      // The timer keeps going after a failed write.
      now = Date.UTC(2026, 0, 6, 7, 0);
      const armed = timers.length;
      await scheduler.tick();
      assert.equal(started.length, 2);
      assert.ok(timers.length > armed, "re-armed after the failed write");
      // A user's change that cannot be saved is refused and rolled back.
      const saved = await handleScheduleRequest({ mode: "schedule-save", schedule: { ...base, name: "Second" } }, scheduler);
      assert.equal(saved.status, 400);
      assert.match((saved.data as { error: string }).error, /could not be saved/);
      assert.equal((await scheduler.list()).length, 1);
      const removed = await handleScheduleRequest({ mode: "schedule-delete", id: "11111111-1111-4111-8111-111111111111" }, scheduler);
      assert.equal(removed.status, 400);
      assert.equal((await scheduler.list()).length, 1);
    } finally {
      console.error = errors;
      scheduler.stop();
    }
  });

  test("review 2: stored schedules need valid unique ids and a well-formed last outcome", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whittle-review2-"));
    const file = path.join(dir, "schedules.json");
    const now = Date.UTC(2026, 0, 5, 6, 0);
    const entry = (id: unknown, extra: Record<string, unknown> = {}) => ({ ...base, id, enabled: true, createdAt: now, updatedAt: now, ...extra });
    writeFileSync(file, JSON.stringify({ version: 1, schedules: [
      entry(undefined), entry("not-an-id"),
      entry("11111111-1111-4111-8111-111111111111", { last: { at: now, outcome: "started", runId: "run-1" } }),
      entry("11111111-1111-4111-8111-111111111111", { name: "Duplicate" }),
      entry("22222222-2222-4222-8222-222222222222", { last: { at: "yesterday", outcome: "maybe", html: "<b>" } }),
    ] }));
    const scheduler = new Scheduler({ file, now: () => now, setTimer: () => 1, clearTimer: () => {}, runStatus: () => undefined, startRun: async () => "x" });
    const views = await scheduler.list();
    assert.deepEqual(views.map((view) => view.id), ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"]);
    assert.equal(views[0].name, "Morning brief");
    assert.deepEqual(views[0].last, { at: now, outcome: "started", runId: "run-1" });
    assert.equal(views[1].last, undefined);
    scheduler.stop();
    assert.ok(validateScheduleInput(base, "UTC"));
  });
}
