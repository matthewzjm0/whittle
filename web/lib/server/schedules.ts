// Scheduled runs on the server: run a pipeline from the server's library (lib/server/hub.ts) on a schedule, with
// limits, through the shared RunManager so results show in the Runs tab and the completion webhook fires.
// Server-only; never import from client code.
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { BUDGET_LIMITS } from "../pipeline/budget";
import type { RunBudget } from "../pipeline/budget";
import { parseCustomEndpoint } from "../pipeline/endpoint";
import { runManager } from "../pipeline/http";
import { runsDirectory } from "../pipeline/jobs";
import type { RunStatus } from "../pipeline/jobs";
import { LIMITS, safeError } from "../pipeline/limits";
import { hasBrand, markBrand } from "../pipeline/brand";

export type ScheduleSpec =
  | { kind: "daily"; time: string }
  | { kind: "weekdays"; time: string }
  | { kind: "interval"; hours: number };

export type ScheduleBudget = { maxModelCalls: number; maxDurationMs: number; maxCostUsd?: number };

export type ScheduleOutcome = { at: number; outcome: "started" | "skipped"; reason?: string; runId?: string };

export type Schedule = {
  id: string;
  name: string;
  /** File name of a pipeline in the server's library (WHITTLE_PIPELINES_DIR). */
  pipeline: string;
  /** Omitted: the pipeline's saved input. */
  input?: string;
  spec: ScheduleSpec;
  timeZone: string;
  budget: ScheduleBudget;
  /** Stored in the schedules file (mode 0600) but never returned by the API. */
  webhookUrl?: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  lastRunId?: string;
  lastRunAt?: number;
  last?: ScheduleOutcome;
  nextRunAt?: number;
};

/** What the API returns: the webhook URL is replaced by a flag, and the last run's live status is added. */
export type ScheduleView = Omit<Schedule, "webhookUrl"> & { hasWebhook: boolean; lastRunStatus?: RunStatus };

export const SCHEDULE_LIMITS = {
  schedules: 50,
  nameChars: 128,
  maxIntervalHours: 168,
  /** A firing missed while the server was down runs once on startup if it was due at most this long ago. */
  missedGraceMs: 60 * 60_000,
  /** Longest single timer; the loop simply re-arms (setTimeout overflows above ~24.8 days). */
  maxTimerMs: 6 * 60 * 60_000,
} as const;

const SCHEDULE_ERROR = Symbol.for("whittle.ScheduleError");
export class ScheduleError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean { return hasBrand(value, SCHEDULE_ERROR); }
  constructor(message?: string) { super(message); this.name = "ScheduleError"; markBrand(this, SCHEDULE_ERROR); }
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** WHITTLE_SCHEDULES_FILE, else schedules.json next to the run history folder. */
export function schedulesFile(env = process.env): string {
  const configured = env.WHITTLE_SCHEDULES_FILE;
  if (configured && configured.trim()) return path.resolve(/*turbopackIgnore: true*/ configured);
  // Beside a configured runs folder (the mini PC: /var/lib/whittle/schedules.json); locally beside .pipeline-runs.
  if (env.PIPELINE_RUNS_DIR && env.PIPELINE_RUNS_DIR.trim()) return path.join(path.dirname(runsDirectory()), "schedules.json");
  return path.resolve(/*turbopackIgnore: true*/ process.cwd(), ".pipeline-schedules.json");
}

export function serverTimeZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}

export function validTimeZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || !zone || zone.length > 64) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return true; } catch { return false; }
}

// ---- Next-run computation -------------------------------------------------------------------------------

type Parts = { year: number; month: number; day: number; hour: number; minute: number; weekday: number };
const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function zoned(ms: number, zone: string): Parts {
  let format = formatters.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" });
    formatters.set(zone, format);
  }
  const map: Record<string, string> = {};
  for (const part of format.formatToParts(new Date(ms))) map[part.type] = part.value;
  return { year: +map.year, month: +map.month, day: +map.day, hour: +map.hour % 24, minute: +map.minute, weekday: WEEKDAYS[map.weekday] ?? 0 };
}

/** Offset of the zone from UTC at an instant, in ms. */
function offset(ms: number, zone: string): number {
  const p = zoned(ms, zone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(ms / 60_000) * 60_000;
}

/**
 * The instant of a local wall time. An ambiguous time (clocks go back) resolves to the first occurrence; a time
 * that does not exist (clocks go forward) resolves to the same distance past the gap, e.g. 02:30 becomes 03:30.
 */
export function zonedTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, zone: string): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const before = offset(guess - 86_400_000, zone);
  const after = offset(guess + 86_400_000, zone);
  const matches = [guess - before, guess - after].filter((candidate) => {
    const p = zoned(candidate, zone);
    return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute;
  });
  return matches.length ? Math.min(...matches) : guess - before;
}

/** The first firing strictly after `after`. Interval schedules count from `anchor` (when the schedule was saved). */
export function nextRunAt(spec: ScheduleSpec, timeZone: string, after: number, anchor = after): number {
  if (spec.kind === "interval") {
    const step = spec.hours * 3_600_000;
    if (after < anchor) return anchor + step;
    return anchor + (Math.floor((after - anchor) / step) + 1) * step;
  }
  const [hour, minute] = spec.time.split(":").map(Number);
  const today = zoned(after, timeZone);
  for (let days = 0; days < 10; days += 1) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + days));
    const weekday = date.getUTCDay();
    if (spec.kind === "weekdays" && (weekday === 0 || weekday === 6)) continue;
    const at = zonedTimeToUtc(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), hour, minute, timeZone);
    if (at > after) return at;
  }
  throw new ScheduleError("No next run time could be computed.");
}

export function describeSpec(spec: ScheduleSpec): string {
  if (spec.kind === "interval") return `Every ${spec.hours} hour${spec.hours === 1 ? "" : "s"}`;
  return `${spec.kind === "daily" ? "Every day" : "Weekdays"} at ${spec.time}`;
}

// ---- Validation ------------------------------------------------------------------------------------------

function only(value: Record<string, unknown>, keys: string[], what: string) {
  const extra = Object.keys(value).filter((key) => !keys.includes(key));
  if (extra.length) throw new ScheduleError(`Unknown ${what} field: ${extra[0]}.`);
}

function object(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ScheduleError(`${what} must be an object.`);
  return value as Record<string, unknown>;
}

export function validateSpec(value: unknown): ScheduleSpec {
  const spec = object(value, "spec");
  if (spec.kind === "daily" || spec.kind === "weekdays") {
    only(spec, ["kind", "time"], "spec");
    if (typeof spec.time !== "string" || !TIME.test(spec.time)) throw new ScheduleError("time must be HH:MM (24-hour).");
    return { kind: spec.kind, time: spec.time };
  }
  if (spec.kind === "interval") {
    only(spec, ["kind", "hours"], "spec");
    if (!Number.isInteger(spec.hours) || (spec.hours as number) < 1 || (spec.hours as number) > SCHEDULE_LIMITS.maxIntervalHours) {
      throw new ScheduleError(`hours must be a whole number from 1 to ${SCHEDULE_LIMITS.maxIntervalHours}.`);
    }
    return { kind: "interval", hours: spec.hours as number };
  }
  throw new ScheduleError("spec.kind must be daily, weekdays or interval.");
}

export function validateBudget(value: unknown): ScheduleBudget {
  const budget = object(value, "budget");
  only(budget, ["maxModelCalls", "maxDurationMs", "maxCostUsd"], "budget");
  const { maxModelCalls: calls, maxDurationMs: ms, maxCostUsd: cost } = budget;
  if (!Number.isInteger(calls) || (calls as number) < 1 || (calls as number) > LIMITS.pipelineModelCalls) {
    throw new ScheduleError(`A model-call limit from 1 to ${LIMITS.pipelineModelCalls} is required.`);
  }
  if (!Number.isInteger(ms) || (ms as number) < 1000 || (ms as number) > BUDGET_LIMITS.maxDurationMs) {
    throw new ScheduleError(`A time limit from 1 second to ${BUDGET_LIMITS.maxDurationMs / 60_000} minutes is required.`);
  }
  if (cost !== undefined && !(typeof cost === "number" && Number.isFinite(cost) && cost > 0 && cost <= BUDGET_LIMITS.maxCostUsd)) {
    throw new ScheduleError(`The cost limit must be greater than 0 and at most ${BUDGET_LIMITS.maxCostUsd}.`);
  }
  return { maxModelCalls: calls as number, maxDurationMs: ms as number, ...(cost === undefined ? {} : { maxCostUsd: cost as number }) };
}

/** Fields a client may set. `webhookUrl`: a URL sets it, "" clears it, omitted keeps the stored one. */
export type ScheduleInput = {
  id?: string; name: string; pipeline: string; input?: string; spec: ScheduleSpec; timeZone: string;
  budget: ScheduleBudget; webhookUrl?: string; enabled: boolean;
};

export function validateScheduleInput(value: unknown, defaultZone = serverTimeZone()): ScheduleInput {
  const body = object(value, "schedule");
  only(body, ["id", "name", "pipeline", "input", "spec", "timeZone", "budget", "webhookUrl", "enabled"], "schedule");
  if (body.id !== undefined && (typeof body.id !== "string" || !ID.test(body.id))) throw new ScheduleError("id is not a schedule ID.");
  if (typeof body.name !== "string" || !body.name.trim() || body.name.length > SCHEDULE_LIMITS.nameChars) {
    throw new ScheduleError(`name is required (at most ${SCHEDULE_LIMITS.nameChars} characters).`);
  }
  if (typeof body.pipeline !== "string" || !body.pipeline.trim() || body.pipeline.length > 255 || /[/\\\0]/.test(body.pipeline) || body.pipeline.startsWith(".")) {
    throw new ScheduleError("pipeline must be a file name from the server's library.");
  }
  if (body.input !== undefined && (typeof body.input !== "string" || body.input.length > LIMITS.inputChars)) {
    throw new ScheduleError(`input must be text of at most ${LIMITS.inputChars} characters.`);
  }
  const timeZone = body.timeZone === undefined || body.timeZone === "" ? defaultZone : body.timeZone;
  if (!validTimeZone(timeZone)) throw new ScheduleError("timeZone must be an IANA time zone such as Europe/Berlin.");
  if (body.webhookUrl !== undefined) {
    if (typeof body.webhookUrl !== "string" || body.webhookUrl.length > 2048) throw new ScheduleError("webhookUrl must be a URL.");
    if (body.webhookUrl) {
      try { parseCustomEndpoint(body.webhookUrl); } catch (error) { throw new ScheduleError(`webhookUrl: ${safeError(error).message}`); }
    }
  }
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") throw new ScheduleError("enabled must be true or false.");
  return {
    ...(body.id ? { id: body.id as string } : {}),
    name: body.name.trim(),
    pipeline: body.pipeline.trim(),
    ...(body.input === undefined ? {} : { input: body.input as string }),
    spec: validateSpec(body.spec),
    timeZone,
    budget: validateBudget(body.budget),
    ...(body.webhookUrl === undefined ? {} : { webhookUrl: body.webhookUrl as string }),
    enabled: body.enabled !== false,
  };
}

export function validateScheduleId(value: unknown): string {
  if (typeof value !== "string" || !ID.test(value)) throw new ScheduleError("id is not a schedule ID.");
  return value;
}

// ---- Scheduler -------------------------------------------------------------------------------------------

export type SchedulerOptions = {
  /** null keeps schedules in memory only (tests). */
  file: string | null;
  /** Starts the run and returns its ID; throws (with a safe message) when the pipeline cannot run. */
  startRun: (schedule: Schedule) => Promise<string>;
  /** Status of a run in the RunManager, or undefined when it is unknown. */
  runStatus: (runId: string) => RunStatus | undefined;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  defaultTimeZone?: string;
};

function validOutcome(value: unknown): value is ScheduleOutcome {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { at, outcome, reason, runId, ...rest } = value as Record<string, unknown>;
  return Object.keys(rest).length === 0 && typeof at === "number" && Number.isFinite(at)
    && (outcome === "started" || outcome === "skipped")
    && (reason === undefined || (typeof reason === "string" && reason.length <= 500))
    && (runId === undefined || (typeof runId === "string" && runId.length <= 64));
}

export class Scheduler {
  private schedules: Schedule[] = [];
  private loaded: Promise<void> | undefined;
  private timer: unknown;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;
  private stopped = false;
  private writeError: string | undefined;

  constructor(private readonly options: SchedulerOptions) {
    this.now = options.now ?? Date.now;
  }

  /** Loads the file once, applies the missed-run policy and arms the timer. */
  start(): Promise<void> {
    this.loaded ??= this.serial(async () => {
      // Only a failed read rejects (and is retried on the next call). Once the file is read, the in-memory state is
      // authoritative: a failed write must not make the next request re-read the file and fire the same runs again.
      this.schedules = await this.read();
      try {
        const now = this.now();
        const due: Schedule[] = [];
        for (const schedule of this.schedules) {
          if (!schedule.enabled) { delete schedule.nextRunAt; continue; }
          if (schedule.nextRunAt !== undefined && schedule.nextRunAt <= now) {
            // Judge the most recent missed firing, not the oldest: a daily schedule missed for a week still runs once
            // if today's time was within the grace period.
            const latest = this.latestMissed(schedule, now);
            if (now - latest <= SCHEDULE_LIMITS.missedGraceMs) due.push(schedule);
            else schedule.last = { at: now, outcome: "skipped", reason: "Missed while the server was down (more than an hour ago)." };
          }
          schedule.nextRunAt = nextRunAt(schedule.spec, schedule.timeZone, now, schedule.createdAt);
        }
        for (const schedule of due) await this.fire(schedule);
        if (this.schedules.length) await this.persist();
      } finally {
        this.arm();
      }
    });
    this.loaded.catch(() => { this.loaded = undefined; });
    return this.loaded;
  }

  /** The last firing time at or before `now`, starting from a stored nextRunAt that is already due. */
  private latestMissed(schedule: Schedule, now: number): number {
    let latest = schedule.nextRunAt!;
    // Bounded: an hourly schedule needs one step per missed hour; past the cap the firing counts as too old.
    for (let step = 0; step < 10_000; step += 1) {
      const following = nextRunAt(schedule.spec, schedule.timeZone, latest, schedule.createdAt);
      if (following > now || following <= latest) return latest;
      latest = following;
    }
    return schedule.nextRunAt!;
  }

  /** The last error writing the schedules file, if the most recent write failed. */
  storageError(): string | undefined {
    return this.writeError;
  }

  stop() {
    this.stopped = true;
    if (this.timer !== undefined) (this.options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)))(this.timer);
    this.timer = undefined;
  }

  async list(): Promise<ScheduleView[]> {
    await this.start();
    return this.schedules.map((schedule) => this.view(schedule));
  }

  async save(input: ScheduleInput): Promise<ScheduleView> {
    await this.start();
    return this.serial(async () => {
      const before = structuredClone(this.schedules);
      const now = this.now();
      let schedule = input.id ? this.schedules.find((item) => item.id === input.id) : undefined;
      if (input.id && !schedule) throw new ScheduleError("Unknown schedule.");
      if (!schedule) {
        if (this.schedules.length >= SCHEDULE_LIMITS.schedules) throw new ScheduleError(`At most ${SCHEDULE_LIMITS.schedules} schedules.`);
        schedule = { id: randomUUID(), createdAt: now } as Schedule;
        this.schedules.push(schedule);
      }
      const specChanged = JSON.stringify(schedule.spec) !== JSON.stringify(input.spec) || schedule.timeZone !== input.timeZone;
      Object.assign(schedule, {
        name: input.name, pipeline: input.pipeline, spec: input.spec, timeZone: input.timeZone,
        budget: input.budget, enabled: input.enabled, updatedAt: now,
      });
      if (input.input === undefined) delete schedule.input; else schedule.input = input.input;
      if (input.webhookUrl === "") delete schedule.webhookUrl;
      else if (input.webhookUrl !== undefined) schedule.webhookUrl = input.webhookUrl;
      // Interval schedules count from when their timing last changed.
      if (specChanged) schedule.createdAt = now;
      if (schedule.enabled) schedule.nextRunAt = nextRunAt(schedule.spec, schedule.timeZone, now, schedule.createdAt);
      else delete schedule.nextRunAt;
      await this.writeOrRollback(before);
      this.arm();
      return this.view(schedule);
    });
  }

  async remove(id: string): Promise<boolean> {
    await this.start();
    return this.serial(async () => {
      const before = this.schedules;
      this.schedules = this.schedules.filter((item) => item.id !== id);
      if (this.schedules.length === before.length) return false;
      await this.writeOrRollback(before);
      this.arm();
      return true;
    });
  }

  /** Starts the schedule now (outside its timing); its next scheduled firing is unchanged. */
  async runNow(id: string): Promise<ScheduleView> {
    await this.start();
    return this.serial(async () => {
      const schedule = this.schedules.find((item) => item.id === id);
      if (!schedule) throw new ScheduleError("Unknown schedule.");
      await this.fire(schedule);
      await this.persist();
      return this.view(schedule);
    });
  }

  /** Runs every enabled schedule that is due. Called by the timer; exposed for tests. */
  tick(): Promise<void> {
    return this.serial(async () => {
      try {
        const now = this.now();
        let changed = false;
        for (const schedule of this.schedules) {
          if (!schedule.enabled || schedule.nextRunAt === undefined || schedule.nextRunAt > now) continue;
          await this.fire(schedule);
          schedule.nextRunAt = nextRunAt(schedule.spec, schedule.timeZone, now, schedule.createdAt);
          changed = true;
        }
        if (changed) await this.persist();
      } finally {
        // Always re-arm (arm() clears the previous handle), so a failed write never stops the timer.
        this.arm();
      }
    });
  }

  private async fire(schedule: Schedule) {
    const at = this.now();
    if (schedule.lastRunId && this.options.runStatus(schedule.lastRunId) === "running") {
      schedule.last = { at, outcome: "skipped", reason: "The previous run of this schedule is still running." };
      return;
    }
    try {
      const runId = await this.options.startRun(schedule);
      schedule.lastRunId = runId;
      schedule.lastRunAt = at;
      schedule.last = { at, outcome: "started", runId };
    } catch (error) {
      schedule.last = { at, outcome: "skipped", reason: error instanceof Error && error.message ? error.message.slice(0, 500) : "The run could not be started." };
    }
  }

  private arm() {
    if (this.stopped) return;
    const clear = this.options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    if (this.timer !== undefined) clear(this.timer);
    this.timer = undefined;
    const next = Math.min(...this.schedules.filter((item) => item.enabled && item.nextRunAt !== undefined).map((item) => item.nextRunAt!));
    if (!Number.isFinite(next)) return;
    const delay = Math.min(Math.max(0, next - this.now()), SCHEDULE_LIMITS.maxTimerMs);
    const set = this.options.setTimer ?? ((fn, ms) => { const handle = setTimeout(fn, ms); handle.unref?.(); return handle; });
    this.timer = set(() => { void this.tick().catch(() => {}); }, delay);
  }

  private view(schedule: Schedule): ScheduleView {
    const { webhookUrl, ...rest } = schedule;
    const status = schedule.lastRunId ? this.options.runStatus(schedule.lastRunId) : undefined;
    return { ...rest, hasWebhook: !!webhookUrl, ...(status ? { lastRunStatus: status } : {}) };
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  private async read(): Promise<Schedule[]> {
    if (!this.options.file) return this.schedules;
    let raw: string;
    try { raw = await fs.readFile(this.options.file, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new ScheduleError("The schedules file cannot be read.");
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new ScheduleError("The schedules file is not valid JSON."); }
    const list = (parsed as { schedules?: unknown })?.schedules;
    if (!Array.isArray(list)) throw new ScheduleError("The schedules file is not valid.");
    const result: Schedule[] = [];
    for (const item of list.slice(0, SCHEDULE_LIMITS.schedules)) {
      try {
        const stored = item as Schedule;
        // Every stored schedule needs its own valid id; otherwise it could never be edited, deleted or run.
        if (typeof stored?.id !== "string" || !ID.test(stored.id) || result.some((other) => other.id === stored.id)) continue;
        const input = validateScheduleInput({
          id: stored.id, name: stored.name, pipeline: stored.pipeline, input: stored.input, spec: stored.spec,
          timeZone: stored.timeZone, budget: stored.budget, webhookUrl: stored.webhookUrl, enabled: stored.enabled,
        }, this.options.defaultTimeZone);
        const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : undefined;
        result.push({
          ...input, id: input.id!, enabled: input.enabled,
          createdAt: number(stored.createdAt) ?? this.now(), updatedAt: number(stored.updatedAt) ?? this.now(),
          ...(typeof stored.lastRunId === "string" ? { lastRunId: stored.lastRunId } : {}),
          ...(number(stored.lastRunAt) !== undefined ? { lastRunAt: stored.lastRunAt } : {}),
          ...(validOutcome(stored.last) ? { last: stored.last } : {}),
          ...(number(stored.nextRunAt) !== undefined ? { nextRunAt: stored.nextRunAt } : {}),
        });
      } catch { /* A corrupt entry is dropped rather than stopping every schedule. */ }
    }
    return result;
  }

  /** Writes, recording (not throwing) a failure: used after runs have started, which cannot be undone. */
  private async persist() {
    try { await this.write(); }
    catch { console.error("[whittle] The schedules file could not be written; schedules keep running from memory."); }
  }

  /** Writes a user's change, restoring the previous schedules if the file cannot be written. */
  private async writeOrRollback(previous: Schedule[]) {
    try { await this.write(); }
    catch {
      this.schedules = previous;
      throw new ScheduleError("The change could not be saved: the schedules file cannot be written.");
    }
  }

  private async write() {
    if (!this.options.file) return;
    const file = this.options.file;
    const temp = `${file}.${process.pid}.tmp`;
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      // Webhook URLs can carry tokens: keep the file private to the service user.
      await fs.writeFile(temp, `${JSON.stringify({ version: 1, schedules: this.schedules }, null, 2)}\n`, { mode: 0o600 });
      await fs.rename(temp, file);
    } catch (error) {
      this.writeError = "The schedules file cannot be written. Schedules keep running, but changes are lost when the server restarts.";
      await fs.rm(temp, { force: true }).catch(() => {});
      throw error;
    }
    this.writeError = undefined;
  }
}

/** The budget a scheduled run gets. */
export function runBudget(budget: ScheduleBudget): RunBudget {
  return { maxModelCalls: budget.maxModelCalls, maxDurationMs: budget.maxDurationMs, ...(budget.maxCostUsd === undefined ? {} : { maxCostUsd: budget.maxCostUsd }) };
}

const SCHEDULER_KEY = Symbol.for("whittle.scheduler");

/**
 * One scheduler per server process (kept on globalThis like runManager()). It starts on the first request to
 * the pipeline API or /mcp, and at server start through instrumentation.ts; the systemd service keeps the
 * process, and so the timer, alive.
 */
export function scheduler(): Scheduler {
  const holder = globalThis as unknown as Record<symbol, Scheduler | undefined>;
  holder[SCHEDULER_KEY] ??= new Scheduler({
    file: schedulesFile(),
    runStatus: (runId) => runManager().get(runId)?.run.status,
    startRun: async (schedule) => {
      const { agentHub } = await import("./hub");
      await runManager().load();
      const hub = await agentHub();
      const { summary } = await hub.handlers.startLibraryRun({
        name: schedule.pipeline, ...(schedule.input === undefined ? {} : { input: schedule.input }),
        budget: runBudget(schedule.budget), ...(schedule.webhookUrl ? { webhookUrl: schedule.webhookUrl } : {}), requireKeys: true,
      });
      return summary.id;
    },
  });
  return holder[SCHEDULER_KEY]!;
}

/** Starts the scheduler without waiting; errors (e.g. an unreadable file) surface through the schedule API. */
export function ensureScheduler(): void {
  void scheduler().start().catch(() => {});
}

export const SCHEDULE_MODES = new Set(["schedule-list", "schedule-save", "schedule-delete", "schedule-run-now"]);

/** The schedule API behind handlePipelineRequest (same-origin and, in server mode, token-protected by proxy.ts). */
export async function handleScheduleRequest(body: Record<string, unknown>, target: Scheduler = scheduler()): Promise<{ status: number; data: unknown }> {
  const keys = (allowed: string[]) => {
    if (Object.keys(body).some((key) => !allowed.includes(key))) throw new ScheduleError("Unknown request field.");
  };
  try {
    switch (body.mode) {
      case "schedule-list":
        keys(["mode"]);
        return { status: 200, data: { schedules: await target.list(), serverTimeZone: serverTimeZone(), ...(target.storageError() ? { warning: target.storageError() } : {}) } };
      case "schedule-save":
        keys(["mode", "schedule"]);
        return { status: 200, data: { schedule: await target.save(validateScheduleInput(body.schedule)) } };
      case "schedule-delete":
        keys(["mode", "id"]);
        if (!(await target.remove(validateScheduleId(body.id)))) return { status: 404, data: { error: "Unknown schedule." } };
        return { status: 200, data: { deleted: true } };
      case "schedule-run-now":
        keys(["mode", "id"]);
        return { status: 200, data: { schedule: await target.runNow(validateScheduleId(body.id)) } };
      default:
        return { status: 400, data: { error: "Invalid request." } };
    }
  } catch (error) {
    if (error instanceof ScheduleError) return { status: 400, data: { error: error.message } };
    return { status: 503, data: { error: "Schedules are not available on this server." } };
  }
}
