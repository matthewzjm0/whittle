import type { RunBudget } from "../../lib/pipeline/budget";
import type { RunSummary, RunEvent } from "../../lib/pipeline/jobs";
import type { RunSettings } from "./studio-state";

export type { RunSummary, RunEvent };

/** Must match RUN_LIMITS.eventsPerPoll on the server: a full page means more events are waiting. */
const EVENTS_PER_POLL = 200;

async function call<T>(body: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/pipeline", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), ...(signal ? { signal } : {}),
  });
  let data: unknown;
  try { data = await response.json(); } catch { data = undefined; }
  if (!response.ok) {
    const message = data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string" ? (data as { error: string }).error : `Request failed (${response.status}).`;
    throw new BackgroundRunError(message, response.status);
  }
  return data as T;
}

export class BackgroundRunError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export function runBudgetFromSettings(settings: RunSettings): RunBudget {
  return {
    ...(settings.maxCostUsd === undefined ? {} : { maxCostUsd: settings.maxCostUsd }),
    ...(settings.maxModelCalls === undefined ? {} : { maxModelCalls: settings.maxModelCalls }),
    ...(settings.maxDurationMinutes === undefined ? {} : { maxDurationMs: settings.maxDurationMinutes * 60_000 }),
  };
}

export async function startBackgroundRun(body: Record<string, unknown>, signal?: AbortSignal): Promise<RunSummary> {
  return (await call<{ run: RunSummary }>({ ...body, mode: "run-start" }, signal)).run;
}

/** Continues an interrupted run. The body is the same as run-start's (keys included) and must match the original. */
export async function resumeBackgroundRun(body: Record<string, unknown>, signal?: AbortSignal): Promise<RunSummary> {
  return (await call<{ run: RunSummary }>({ ...body, mode: "run-resume" }, signal)).run;
}

export async function stopBackgroundRun(runId: string): Promise<boolean> {
  return (await call<{ stopped: boolean }>({ mode: "run-stop", runId })).stopped;
}

export async function listBackgroundRuns(signal?: AbortSignal): Promise<{ runs: RunSummary[]; running: number }> {
  return call<{ runs: RunSummary[]; running: number }>({ mode: "run-list" }, signal);
}

export async function getBackgroundRun(runId: string, after = 0, signal?: AbortSignal): Promise<{ run: RunSummary; events: RunEvent[] }> {
  return call<{ run: RunSummary; events: RunEvent[] }>({ mode: "run-status", runId, after }, signal);
}

export async function deleteBackgroundRun(runId: string): Promise<void> {
  await call({ mode: "run-delete", runId });
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason ?? new DOMException("Aborted", "AbortError")); return; }
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new DOMException("Aborted", "AbortError")); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Follows a background run until it settles, passing each new event to onEvent in order.
 * Aborting `signal` only stops following; the run itself keeps going on the server.
 * Transient network errors are retried with backoff so a sleeping laptop or flaky Wi-Fi does not lose the run.
 */
export async function followBackgroundRun(
  runId: string,
  onEvent: (event: RunEvent) => void,
  options: { signal: AbortSignal; after?: number; intervalMs?: number; hiddenIntervalMs?: number },
): Promise<RunSummary> {
  let after = options.after ?? 0;
  let failures = 0;
  for (;;) {
    let page: { run: RunSummary; events: RunEvent[] };
    try {
      page = await getBackgroundRun(runId, after, options.signal);
      failures = 0;
    } catch (error) {
      if (options.signal.aborted) throw error;
      // A missing run or a rejected request will not fix itself; anything else is retried.
      if (error instanceof BackgroundRunError && error.status < 500 && error.status !== 429) throw error;
      failures += 1;
      if (failures > 30) throw error;
      await wait(Math.min(30_000, 1000 * 2 ** Math.min(failures, 5)), options.signal);
      continue;
    }
    for (const event of page.events) {
      after = Math.max(after, event.seq);
      onEvent(event);
    }
    if (page.run.status !== "running" && page.events.length < EVENTS_PER_POLL) return page.run;
    if (page.events.length >= EVENTS_PER_POLL) continue;
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    await wait(hidden ? options.hiddenIntervalMs ?? 5000 : options.intervalMs ?? 1000, options.signal);
  }
}

export function formatRunDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Shows a system notification when the page is in the background and the user opted in. */
export function notifyRunFinished(title: string, body: string): void {
  try {
    if (typeof Notification === "undefined" || Notification.permission !== "granted" || document.visibilityState !== "hidden") return;
    new Notification(title, { body: body.slice(0, 180), tag: "whittle-run" });
  } catch { /* Notifications are best effort. */ }
}
