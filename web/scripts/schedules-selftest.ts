import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMcpHandlers } from "../cli/mcp/handlers";
import type { McpConfig } from "../cli/mcp/handlers";
import { handlePipelineRequest } from "../lib/pipeline/http";
import type { RunStatus } from "../lib/pipeline/jobs";
import { PipelineError } from "../lib/pipeline/limits";
import type { CustomHttp } from "../lib/pipeline/types";
import {
  handleScheduleRequest, nextRunAt, runBudget, SCHEDULE_LIMITS, Scheduler, schedulesFile, validateScheduleInput,
} from "../lib/server/schedules";
import type { Schedule, SchedulerOptions } from "../lib/server/schedules";
import { chainGraph, echoComplete, pipelineText } from "./cli-selftest";

type Test = (name: string, run: () => void | Promise<void>) => void;

const HOUR = 3_600_000;
const WEBHOOK = "https://hooks.example.com/notify/fake-test-token-not-real";
const base = {
  name: "Morning brief", pipeline: "chain.whittle.json", spec: { kind: "daily", time: "07:00" }, timeZone: "UTC",
  budget: { maxModelCalls: 10, maxDurationMs: 60_000 },
};

/** A scheduler on a fake clock with recorded timers and starts. */
function harness(start = Date.UTC(2026, 0, 5, 6, 0), extra: Partial<SchedulerOptions> = {}) {
  let now = start;
  const timers: number[] = [];
  const started: Schedule[] = [];
  const status = new Map<string, RunStatus>();
  let counter = 0;
  const scheduler = new Scheduler({
    file: null,
    now: () => now,
    setTimer: (_fn, ms) => { timers.push(ms); return timers.length; },
    clearTimer: () => {},
    runStatus: (id) => status.get(id),
    startRun: async (schedule) => { started.push(schedule); const id = `run-${++counter}`; status.set(id, "running"); return id; },
    ...extra,
  });
  return { scheduler, timers, started, status, set: (ms: number) => { now = ms; }, now: () => now };
}

function tempDir() { return mkdtempSync(path.join(tmpdir(), "whittle-schedules-")); }

export function registerScheduleTests(test: Test) {
  test("schedules: next run for daily, weekdays and interval specs", () => {
    const monday0630 = Date.UTC(2026, 0, 5, 6, 30); // Monday
    assert.equal(nextRunAt({ kind: "daily", time: "07:00" }, "UTC", monday0630), Date.UTC(2026, 0, 5, 7, 0));
    assert.equal(nextRunAt({ kind: "daily", time: "07:00" }, "UTC", Date.UTC(2026, 0, 5, 7, 0)), Date.UTC(2026, 0, 6, 7, 0), "strictly after");
    const friday8 = Date.UTC(2026, 0, 9, 8, 0);
    assert.equal(nextRunAt({ kind: "weekdays", time: "07:00" }, "UTC", friday8), Date.UTC(2026, 0, 12, 7, 0), "skips the weekend");
    assert.equal(nextRunAt({ kind: "daily", time: "07:00" }, "UTC", friday8), Date.UTC(2026, 0, 10, 7, 0));
    const anchor = Date.UTC(2026, 0, 5, 6, 10);
    assert.equal(nextRunAt({ kind: "interval", hours: 3 }, "UTC", anchor, anchor), anchor + 3 * HOUR);
    assert.equal(nextRunAt({ kind: "interval", hours: 3 }, "UTC", anchor + 7 * HOUR, anchor), anchor + 9 * HOUR);
  });

  test("schedules: time zones and daylight saving changes", () => {
    // 07:00 in Berlin is 06:00 UTC in winter and 05:00 UTC in summer.
    assert.equal(nextRunAt({ kind: "daily", time: "07:00" }, "Europe/Berlin", Date.UTC(2026, 0, 5, 0)), Date.UTC(2026, 0, 5, 6));
    assert.equal(nextRunAt({ kind: "daily", time: "07:00" }, "Europe/Berlin", Date.UTC(2026, 6, 6, 0)), Date.UTC(2026, 6, 6, 5));
    // Across the spring change (29 March 2026): the run after Saturday's is at 05:00 UTC on Sunday.
    const saturday = nextRunAt({ kind: "daily", time: "07:00" }, "Europe/Berlin", Date.UTC(2026, 2, 28, 0));
    assert.equal(saturday, Date.UTC(2026, 2, 28, 6));
    assert.equal(nextRunAt({ kind: "daily", time: "07:00" }, "Europe/Berlin", saturday), Date.UTC(2026, 2, 29, 5));
    // A time inside the spring gap (02:30 does not exist) runs at 03:30 local instead of being skipped.
    assert.equal(nextRunAt({ kind: "daily", time: "02:30" }, "Europe/Berlin", Date.UTC(2026, 2, 28, 12)), Date.UTC(2026, 2, 29, 1, 30));
    // A repeated time in autumn (US, 1 November 2026, 01:30 happens twice) runs once, at the first occurrence.
    const first = nextRunAt({ kind: "daily", time: "01:30" }, "America/New_York", Date.UTC(2026, 10, 1, 0));
    assert.equal(first, Date.UTC(2026, 10, 1, 5, 30));
    assert.equal(nextRunAt({ kind: "daily", time: "01:30" }, "America/New_York", first), Date.UTC(2026, 10, 2, 6, 30));
    // Weekdays are judged in the schedule's zone: Friday 23:00 UTC is already Saturday in Tokyo.
    assert.equal(nextRunAt({ kind: "weekdays", time: "09:00" }, "Asia/Tokyo", Date.UTC(2026, 0, 9, 23)), Date.UTC(2026, 0, 12, 0));
  });

  test("schedules: validation requires limits and rejects unknown fields, bad zones and paths", () => {
    const ok = validateScheduleInput(base, "UTC");
    assert.equal(ok.enabled, true);
    assert.equal(validateScheduleInput({ ...base, timeZone: undefined }, "Europe/Berlin").timeZone, "Europe/Berlin");
    const bad = (value: unknown, pattern: RegExp) => assert.throws(() => validateScheduleInput(value, "UTC"), pattern);
    bad({ ...base, budget: { maxDurationMs: 60_000 } }, /model-call limit/);
    bad({ ...base, budget: { maxModelCalls: 5 } }, /time limit/);
    bad({ ...base, budget: { ...base.budget, maxCostUsd: -1 } }, /cost limit/);
    bad({ ...base, timeZone: "Mars/Olympus" }, /timeZone/);
    bad({ ...base, pipeline: "../secret.whittle.json" }, /file name/);
    bad({ ...base, spec: { kind: "daily", time: "7:00" } }, /HH:MM/);
    bad({ ...base, spec: { kind: "interval", hours: 0 } }, /hours/);
    bad({ ...base, spec: { kind: "cron", expr: "* * * * *" } }, /spec.kind/);
    bad({ ...base, extra: 1 }, /Unknown/);
    bad({ ...base, webhookUrl: "ftp://example.com" }, /webhookUrl/);
  });

  test("schedules: persistence round-trip keeps the webhook in a private file but out of lists", async () => {
    const file = path.join(tempDir(), "data", "schedules.json");
    const h = harness();
    const first = new Scheduler({ file, now: h.now, setTimer: () => 1, clearTimer: () => {}, runStatus: () => undefined, startRun: async () => "x" });
    const saved = await first.save(validateScheduleInput({ ...base, webhookUrl: WEBHOOK, input: "today" }, "UTC"));
    assert.equal(saved.hasWebhook, true);
    assert.equal(JSON.stringify(saved).includes("fake-test-token"), false);
    assert.equal(saved.nextRunAt, Date.UTC(2026, 0, 5, 7, 0));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.ok(readFileSync(file, "utf8").includes(WEBHOOK));
    const second = new Scheduler({ file, now: h.now, setTimer: () => 1, clearTimer: () => {}, runStatus: () => undefined, startRun: async () => "x" });
    const [loaded] = await second.list();
    assert.equal(loaded.id, saved.id);
    assert.equal(loaded.input, "today");
    assert.equal(loaded.hasWebhook, true);
    assert.equal(JSON.stringify(await second.list()).includes(WEBHOOK), false);
    // Omitting webhookUrl keeps it; "" clears it.
    assert.equal((await second.save(validateScheduleInput({ ...base, id: saved.id }, "UTC"))).hasWebhook, true);
    assert.equal((await second.save(validateScheduleInput({ ...base, id: saved.id, webhookUrl: "" }, "UTC"))).hasWebhook, false);
    assert.equal(readFileSync(file, "utf8").includes(WEBHOOK), false);
    assert.equal(await second.remove(saved.id), true);
    assert.deepEqual(await second.list(), []);
  });

  test("schedules: the timer fires due runs and skips while the previous run is still running", async () => {
    const h = harness();
    const saved = await h.scheduler.save(validateScheduleInput({ ...base, spec: { kind: "interval", hours: 1 } }, "UTC"));
    assert.equal(h.timers.at(-1), HOUR, "one timer to the next due schedule");
    h.set(h.now() + HOUR);
    await h.scheduler.tick();
    assert.equal(h.started.length, 1);
    let [view] = await h.scheduler.list();
    assert.equal(view.last?.outcome, "started");
    assert.equal(view.lastRunStatus, "running");
    assert.equal(view.nextRunAt, saved.createdAt + 2 * HOUR);
    h.set(h.now() + HOUR);
    await h.scheduler.tick();
    assert.equal(h.started.length, 1, "overlapping firing skipped");
    [view] = await h.scheduler.list();
    assert.equal(view.last?.outcome, "skipped");
    assert.match(view.last?.reason ?? "", /still running/);
    h.status.set(view.lastRunId!, "completed");
    await h.scheduler.runNow(saved.id);
    assert.equal(h.started.length, 2);
    assert.equal((await h.scheduler.list())[0].nextRunAt, view.nextRunAt, "run now does not move the schedule");
    // Disabled schedules never fire.
    await h.scheduler.save(validateScheduleInput({ ...base, id: saved.id, spec: { kind: "interval", hours: 1 }, enabled: false }, "UTC"));
    h.status.set("run-2", "completed");
    h.set(h.now() + 5 * HOUR);
    await h.scheduler.tick();
    assert.equal(h.started.length, 2);
  });

  test("schedules: a pipeline that cannot start is recorded as skipped", async () => {
    const h = harness(undefined, { startRun: async () => { throw new Error("Missing API keys on the server."); } });
    const saved = await h.scheduler.save(validateScheduleInput(base, "UTC"));
    const view = await h.scheduler.runNow(saved.id);
    assert.equal(view.last?.outcome, "skipped");
    assert.match(view.last?.reason ?? "", /Missing API keys/);
    assert.equal(view.lastRunId, undefined);
  });

  test("schedules: missed firings run once on startup only within the last hour", async () => {
    const dir = tempDir();
    const now = Date.UTC(2026, 0, 5, 7, 30);
    const stored = (id: string, time: string, nextRun: number) => ({
      ...base, id, spec: { kind: "daily", time }, enabled: true, createdAt: now - 96 * HOUR, updatedAt: now - 96 * HOUR, nextRunAt: nextRun,
    });
    const file = path.join(dir, "schedules.json");
    writeFileSync(file, JSON.stringify({ version: 1, schedules: [
      stored("11111111-1111-4111-8111-111111111111", "07:00", Date.UTC(2026, 0, 5, 7, 0)), // 30 minutes ago
      stored("22222222-2222-4222-8222-222222222222", "04:00", Date.UTC(2026, 0, 5, 4, 0)), // 3.5 hours ago
      // Down for three days: judged by today's 07:00, which was 30 minutes ago, and run once, not three times.
      stored("33333333-3333-4333-8333-333333333333", "07:00", Date.UTC(2026, 0, 2, 7, 0)),
    ] }));
    const h = harness(now, { file });
    await h.scheduler.start();
    assert.deepEqual(h.started.map((item) => item.id), ["11111111-1111-4111-8111-111111111111", "33333333-3333-4333-8333-333333333333"]);
    const views = await h.scheduler.list();
    assert.match(views[1].last?.reason ?? "", /Missed while the server was down/);
    assert.equal(views[0].nextRunAt, Date.UTC(2026, 0, 6, 7, 0));
    assert.equal(views[1].nextRunAt, Date.UTC(2026, 0, 6, 4, 0));
    assert.equal(views[2].nextRunAt, Date.UTC(2026, 0, 6, 7, 0));
  });

  test("schedules: a scheduled run uses the library pipeline, server keys and the schedule's limits", async () => {
    const dir = path.join(tempDir(), "pipelines");
    mkdirSync(dir);
    writeFileSync(path.join(dir, "chain.whittle.json"), pipelineText("Daily chain", chainGraph()));
    const seen: Array<string | undefined> = [];
    const config: McpConfig = { defaultMaxModelCalls: 50, defaultMaxDurationMs: 30 * 60_000, maxWaitMs: 5_000, agentTools: false };
    const noHttp: CustomHttp = async () => { throw new PipelineError("customProvider"); };
    const env = { WHITTLE_KEY_WRITER: "test-key-not-real" };
    const handlers = createMcpHandlers({ dir, env, complete: echoComplete(seen), customHttp: noHttp, config });
    let runId = "";
    const scheduler = new Scheduler({
      file: null, setTimer: () => 1, clearTimer: () => {}, runStatus: () => undefined,
      startRun: async (schedule) => {
        const { summary } = await handlers.startLibraryRun({ name: schedule.pipeline, input: schedule.input, budget: runBudget(schedule.budget), webhookUrl: schedule.webhookUrl, requireKeys: true });
        runId = summary.id;
        return summary.id;
      },
    });
    const saved = await scheduler.save(validateScheduleInput({ ...base, input: "scheduled input", budget: { maxModelCalls: 7, maxDurationMs: 90_000, maxCostUsd: 0.5 } }, "UTC"));
    const view = await scheduler.runNow(saved.id);
    assert.equal(view.last?.outcome, "started");
    const run = await handlers.getRun({ run_id: runId }) as Record<string, unknown>;
    assert.deepEqual(run.budget, { max_cost_usd: 0.5, max_model_calls: 7, max_duration_seconds: 90 });
    for (let i = 0; i < 50 && (await handlers.getRun({ run_id: runId }) as { status: string }).status === "running"; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(seen.length > 0 && seen.every((key) => key === "test-key-not-real"));
    // Without a key on the server, the firing is skipped instead of failing at the provider.
    const keyless = createMcpHandlers({ dir, env: {}, complete: echoComplete(), customHttp: noHttp, config });
    await assert.rejects(keyless.startLibraryRun({ name: "chain", budget: runBudget(base.budget), requireKeys: true }), /Missing API keys/);
    await assert.rejects(keyless.startLibraryRun({ name: "missing", budget: runBudget(base.budget), requireKeys: true }), /No pipeline named/);
    await handlers.shutdown();
  });

  test("schedules: API validates strictly, never echoes webhooks and is same-origin only", async () => {
    const h = harness();
    const saved = await handleScheduleRequest({ mode: "schedule-save", schedule: { ...base, webhookUrl: WEBHOOK } }, h.scheduler);
    assert.equal(saved.status, 200);
    const id = (saved.data as { schedule: { id: string } }).schedule.id;
    const listed = await handleScheduleRequest({ mode: "schedule-list" }, h.scheduler);
    assert.equal(JSON.stringify(listed.data).includes("fake-test-token"), false);
    assert.equal((listed.data as { schedules: Array<{ hasWebhook: boolean }> }).schedules[0].hasWebhook, true);
    assert.equal((await handleScheduleRequest({ mode: "schedule-list", extra: 1 }, h.scheduler)).status, 400);
    assert.equal((await handleScheduleRequest({ mode: "schedule-save", schedule: { ...base, budget: {} } }, h.scheduler)).status, 400);
    assert.equal((await handleScheduleRequest({ mode: "schedule-delete", id: "nope" }, h.scheduler)).status, 400);
    assert.equal((await handleScheduleRequest({ mode: "schedule-run-now", id }, h.scheduler)).status, 200);
    assert.equal((await handleScheduleRequest({ mode: "schedule-delete", id }, h.scheduler)).status, 200);
    assert.equal((await handleScheduleRequest({ mode: "schedule-delete", id }, h.scheduler)).status, 404);
    // Through the route handler: cross-site requests are refused before the schedule code runs.
    const cross = await handlePipelineRequest(new Request("http://localhost:3000/api/pipeline", {
      method: "POST", headers: { Origin: "https://evil.example", "Content-Type": "application/json" }, body: JSON.stringify({ mode: "schedule-list" }),
    }));
    assert.equal(cross.status, 403);
    // Same-origin requests reach the process-wide scheduler, which reads WHITTLE_SCHEDULES_FILE.
    const holder = globalThis as unknown as Record<symbol, Scheduler | undefined>;
    const key = Symbol.for("whittle.scheduler");
    const previous = { scheduler: holder[key], file: process.env.WHITTLE_SCHEDULES_FILE };
    process.env.WHITTLE_SCHEDULES_FILE = path.join(tempDir(), "schedules.json");
    holder[key] = undefined;
    try {
      assert.equal(schedulesFile(), process.env.WHITTLE_SCHEDULES_FILE);
      const same = await handlePipelineRequest(new Request("http://localhost:3000/api/pipeline", {
        method: "POST", headers: { Origin: "http://localhost:3000", "Content-Type": "application/json" }, body: JSON.stringify({ mode: "schedule-list" }),
      }));
      assert.equal(same.status, 200);
      assert.deepEqual((await same.json()).schedules, []);
    } finally {
      (holder[key] as Scheduler | undefined)?.stop();
      holder[key] = previous.scheduler;
      if (previous.file === undefined) delete process.env.WHITTLE_SCHEDULES_FILE; else process.env.WHITTLE_SCHEDULES_FILE = previous.file;
    }
    assert.ok(SCHEDULE_LIMITS.missedGraceMs === HOUR);
  });
}
