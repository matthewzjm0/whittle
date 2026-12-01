"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { deleteBackgroundRun, formatRunDuration, getBackgroundRun, listBackgroundRuns, stopBackgroundRun } from "./background-run";
import type { RunSummary } from "./background-run";
import { Schedules } from "./Schedules";
import s from "./run-history.module.css";

const STATUS_LABEL: Record<RunSummary["status"], string> = {
  running: "Running", completed: "Completed", failed: "Failed", stopped: "Stopped", interrupted: "Interrupted",
};

function formatWhen(ms: number): string {
  try {
    return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch { return ""; }
}

function formatCost(run: RunSummary): string {
  if (!run.spend.modelCalls) return "No model calls";
  const calls = `${run.spend.modelCalls} model call${run.spend.modelCalls === 1 ? "" : "s"}`;
  return run.spend.costKnown ? `${calls} · $${run.spend.cost.toFixed(run.spend.cost < 0.01 ? 4 : 2)}` : `${calls} · cost unknown`;
}

function limits(run: RunSummary): string {
  const parts = [
    run.budget.maxCostUsd !== undefined ? `$${run.budget.maxCostUsd}` : "",
    run.budget.maxModelCalls !== undefined ? `${run.budget.maxModelCalls} calls` : "",
    run.budget.maxDurationMs !== undefined ? formatRunDuration(run.budget.maxDurationMs) : "",
  ].filter(Boolean);
  return parts.length ? `Limits: ${parts.join(" · ")}` : "";
}

/**
 * Server-side run history. Runs keep going when the tab closes, so this view is where overnight
 * results, failures and costs are reviewed. It polls while any run is active and the page is visible.
 */
export function RunHistory({ onOpenConversation, hasConversation, canResume, onResume }: {
  onOpenConversation: (conversationId: string) => void;
  hasConversation: (conversationId: string) => boolean;
  /** True when this browser still has the run's conversation and pipeline, which a resume rebuilds the request from. */
  canResume: (run: RunSummary) => boolean;
  onResume: (run: RunSummary) => void;
}) {
  const [runs, setRuns] = useState<RunSummary[] | null>(null);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [fullOutput, setFullOutput] = useState<Record<string, string>>({});
  const [filter, setFilter] = useState<"all" | RunSummary["status"]>("all");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(async () => {
    try {
      const result = await listBackgroundRuns();
      setRuns(result.runs);
      setError("");
      return result.running;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Run history could not be loaded.");
      return 0;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loop = async () => {
      const running = await refresh();
      if (cancelled) return;
      const hidden = document.visibilityState === "hidden";
      timer.current = setTimeout(loop, running > 0 ? (hidden ? 10_000 : 2500) : 15_000);
    };
    void loop();
    return () => { cancelled = true; if (timer.current) clearTimeout(timer.current); };
  }, [refresh]);

  async function expand(run: RunSummary) {
    const next = expanded === run.id ? null : run.id;
    setExpanded(next);
    if (next && run.outputTruncated && fullOutput[run.id] === undefined) {
      try {
        const found = await getBackgroundRun(run.id, Number.MAX_SAFE_INTEGER);
        if (found.run.output !== undefined) setFullOutput((previous) => ({ ...previous, [run.id]: found.run.output! }));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "The full output could not be loaded.");
      }
    }
  }

  async function stop(run: RunSummary) {
    try { await stopBackgroundRun(run.id); await refresh(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "The run could not be stopped."); }
  }

  async function remove(run: RunSummary) {
    if (!window.confirm(`Delete the history of "${run.pipelineName}" from ${formatWhen(run.createdAt)}? This cannot be undone.`)) return;
    try { await deleteBackgroundRun(run.id); await refresh(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "The run could not be deleted."); }
  }

  async function copy(text: string) {
    try { await navigator.clipboard.writeText(text); } catch { setError("Copying to the clipboard failed. Select the text and copy it manually."); }
  }

  const visible = (runs ?? []).filter((run) => filter === "all" || run.status === filter);
  const runningCount = (runs ?? []).filter((run) => run.status === "running").length;

  return <section className={s.history} aria-label="Run history">
    <div className={s.toolbar}>
      <p className={s.lead}>Background runs keep going when this tab is closed. Results, errors and costs stay here (saved on the server, without API keys) until you delete them; the newest 100 are kept.</p>
      <div className={s.controls}>
        <label className={s.filter}>Show
          <select value={filter} onChange={(event) => setFilter(event.target.value as typeof filter)} aria-label="Filter runs by status">
            <option value="all">All runs</option>
            {Object.entries(STATUS_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <button type="button" className={s.button} onClick={() => void refresh()}>Refresh</button>
      </div>
    </div>
    <Schedules onRunStarted={() => void refresh()} />
    {error && <p className={s.error} role="alert">{error}</p>}
    {runs === null && !error && <p className={s.empty}>Loading run history…</p>}
    {runs !== null && runs.length === 0 && <p className={s.empty}>No background runs yet. Pipeline chats run in the background by default; their history will appear here.</p>}
    {runningCount > 0 && <p className={s.live} aria-live="polite">{runningCount} run{runningCount === 1 ? "" : "s"} in progress</p>}
    <ul className={s.list}>
      {visible.map((run) => {
        const open = expanded === run.id;
        const output = fullOutput[run.id] ?? run.output;
        const elapsed = run.status === "running" ? run.spend.elapsedMs : (run.finishedAt ?? run.updatedAt) - run.createdAt;
        return <li key={run.id} className={`${s.run} ${s[run.status]}`}>
          <button type="button" className={s.summary} aria-expanded={open} onClick={() => void expand(run)}>
            <span className={s.badge}>{run.stoppedBy === "budget" ? "Limit reached" : run.status === "interrupted" && run.resumable ? "Interrupted · resumable" : STATUS_LABEL[run.status]}</span>
            <span className={s.title}><strong>{run.pipelineName}</strong><small>{run.inputPreview.replace(/\s+/g, " ").slice(0, 140) || "No input"}</small></span>
            <span className={s.meta}><span>{formatWhen(run.createdAt)}</span><span>{formatRunDuration(elapsed)}</span><span>{formatCost(run)}</span></span>
          </button>
          {open && <div className={s.detail}>
            {limits(run) && <p className={s.note}>{limits(run)}</p>}
            {run.error && <p className={s.runError}>{run.error}</p>}
            {run.status === "interrupted" && run.resumable && !canResume(run) && <p className={s.note}>Resuming resends the pipeline, models and conversation from the browser that started this run (API keys are never saved on the server), and that conversation or pipeline is not in this browser.</p>}
            {run.status === "interrupted" && run.resumable && canResume(run) && <p className={s.note}>Resume continues from the last completed block. A block that was mid-call when the server stopped runs again, so that call may be billed twice. If the pipeline, models or conversation changed since, the server refuses and you can retry the message instead.</p>}
            {run.notify?.webhook && <p className={s.note}>{run.notify.error ? `Webhook failed: ${run.notify.error}` : run.notify.sentAt ? "Webhook notified." : "Webhook pending."}</p>}
            {output !== undefined && <>
              <pre className={s.output} tabIndex={0} aria-label="Run output">{output}{run.outputTruncated && fullOutput[run.id] === undefined ? "\n…" : ""}</pre>
            </>}
            <div className={s.actions}>
              {output !== undefined && <button type="button" className={s.button} onClick={() => void copy(output)}>Copy output</button>}
              {run.status === "interrupted" && run.resumable && canResume(run) && <button type="button" className={s.button} onClick={() => onResume(run)}>Resume</button>}
              {run.conversationId && hasConversation(run.conversationId) && <button type="button" className={s.button} onClick={() => onOpenConversation(run.conversationId!)}>Open conversation</button>}
              {run.status === "running"
                ? <button type="button" className={`${s.button} ${s.danger}`} onClick={() => void stop(run)}>Stop run</button>
                : <button type="button" className={`${s.button} ${s.danger}`} onClick={() => void remove(run)}>Delete</button>}
            </div>
          </div>}
        </li>;
      })}
    </ul>
  </section>;
}
