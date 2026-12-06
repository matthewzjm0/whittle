"use client";

import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import type { ScheduleSpec, ScheduleView } from "../../lib/server/schedules";
import s from "./run-history.module.css";

type LibraryItem = { file: string; name?: string; valid: boolean };

async function call<T>(body: object): Promise<T> {
  const response = await fetch("/api/pipeline", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  let data: unknown;
  try { data = await response.json(); } catch { data = undefined; }
  if (!response.ok) {
    const error = data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string" ? (data as { error: string }).error : `Request failed (${response.status}).`;
    throw new Error(error);
  }
  return data as T;
}

function describe(spec: ScheduleSpec): string {
  if (spec.kind === "interval") return `Every ${spec.hours} hour${spec.hours === 1 ? "" : "s"}`;
  return `${spec.kind === "daily" ? "Every day" : "Weekdays"} at ${spec.time}`;
}

function when(ms: number | undefined, zone?: string): string {
  if (ms === undefined) return "—";
  try { return new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", ...(zone ? { timeZone: zone, timeZoneName: "short" } : {}) }); }
  catch { return new Date(ms).toISOString(); }
}

type Draft = {
  id?: string; name: string; pipeline: string; input: string; kind: ScheduleSpec["kind"]; time: string; hours: string;
  timeZone: string; maxModelCalls: string; maxMinutes: string; maxCostUsd: string; webhookUrl: string; clearWebhook: boolean;
  hasWebhook: boolean; enabled: boolean;
};

function emptyDraft(zone: string): Draft {
  return { name: "", pipeline: "", input: "", kind: "daily", time: "07:00", hours: "6", timeZone: zone, maxModelCalls: "20", maxMinutes: "30", maxCostUsd: "", webhookUrl: "", clearWebhook: false, hasWebhook: false, enabled: true };
}

function draftFrom(item: ScheduleView): Draft {
  return {
    id: item.id, name: item.name, pipeline: item.pipeline, input: item.input ?? "", kind: item.spec.kind,
    time: item.spec.kind === "interval" ? "07:00" : item.spec.time, hours: item.spec.kind === "interval" ? String(item.spec.hours) : "6",
    timeZone: item.timeZone, maxModelCalls: String(item.budget.maxModelCalls), maxMinutes: String(item.budget.maxDurationMs / 60_000),
    maxCostUsd: item.budget.maxCostUsd === undefined ? "" : String(item.budget.maxCostUsd), webhookUrl: "", clearWebhook: false,
    hasWebhook: item.hasWebhook, enabled: item.enabled,
  };
}

function toRequest(draft: Draft) {
  const spec = draft.kind === "interval" ? { kind: "interval", hours: Number(draft.hours) } : { kind: draft.kind, time: draft.time };
  const minutes = Number(draft.maxMinutes);
  return {
    ...(draft.id ? { id: draft.id } : {}),
    name: draft.name, pipeline: draft.pipeline, ...(draft.input.trim() ? { input: draft.input } : {}), spec, timeZone: draft.timeZone,
    budget: {
      maxModelCalls: Number(draft.maxModelCalls),
      maxDurationMs: Number.isFinite(minutes) ? Math.round(minutes * 60_000) : NaN,
      ...(draft.maxCostUsd.trim() ? { maxCostUsd: Number(draft.maxCostUsd) } : {}),
    },
    ...(draft.clearWebhook ? { webhookUrl: "" } : draft.webhookUrl.trim() ? { webhookUrl: draft.webhookUrl.trim() } : {}),
    enabled: draft.enabled,
  };
}

/**
 * Scheduled runs of pipelines from the server's library. They run on the server with its API keys and the
 * schedule's limits; their results appear in the run history below like any other background run.
 */
export function Schedules({ onRunStarted }: { onRunStarted?: () => void }) {
  const [items, setItems] = useState<ScheduleView[] | null>(null);
  const [zone, setZone] = useState("UTC");
  const [library, setLibrary] = useState<LibraryItem[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const result = await call<{ schedules: ScheduleView[]; serverTimeZone: string; warning?: string }>({ mode: "schedule-list" });
      setItems(result.schedules);
      setZone(result.serverTimeZone);
      setWarning(typeof result.warning === "string" ? result.warning : "");
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Schedules could not be loaded.");
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loop = async () => {
      if (document.visibilityState !== "hidden") await refresh();
      if (!cancelled) timer = setTimeout(loop, 30_000);
    };
    void loop();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [refresh]);

  async function openForm(item?: ScheduleView) {
    setDraft(item ? draftFrom(item) : emptyDraft(zone));
    try {
      const result = await call<{ pipelines: LibraryItem[] }>({ mode: "library-list" });
      setLibrary(result.pipelines);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The server's pipeline library could not be loaded.");
    }
  }

  async function act(work: () => Promise<unknown>, fallback: string) {
    setBusy(true);
    let failure = "";
    try { await work(); }
    catch (cause) { failure = cause instanceof Error ? cause.message : fallback; }
    await refresh();
    if (failure) setError(failure);
    setBusy(false);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!draft) return;
    await act(async () => { await call({ mode: "schedule-save", schedule: toRequest(draft) }); setDraft(null); }, "The schedule could not be saved.");
  }

  const update = (patch: Partial<Draft>) => setDraft((current) => current ? { ...current, ...patch } : current);

  const compact = !draft && !error && !warning && (items === null || items.length === 0);
  return <section aria-label="Schedules" className={s.detail} style={compact ? { borderTop: 0, padding: 0 } : { border: "1px solid var(--line)", borderRadius: 10, background: "var(--panel)" }}>
    <div className={s.toolbar}>
      <p className={s.lead} title="Runs a published pipeline at set times, with the server's API keys and the limits you set."><strong>Schedules</strong>{items && items.length > 0 ? ` (${items.length})` : ""}</p>
      <div className={s.controls}>
        {!draft && <button type="button" className={s.button} onClick={() => void openForm()}>New schedule</button>}
      </div>
    </div>
    {error && <p className={s.error} role="alert">{error}</p>}
    {warning && <p className={s.error} role="status">{warning}</p>}
    {draft && <form onSubmit={(event) => void submit(event)} aria-label={draft.id ? "Edit schedule" : "New schedule"} style={{ display: "grid", gap: 8, gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", fontSize: 12 }}>
      <label className={s.filter}>Name <input required value={draft.name} onChange={(event) => update({ name: event.target.value })} /></label>
      <label className={s.filter}>Pipeline
        <select required value={draft.pipeline} onChange={(event) => update({ pipeline: event.target.value })}>
          <option value="">Choose…</option>
          {draft.pipeline && !library.some((item) => item.file === draft.pipeline) && <option value={draft.pipeline}>{draft.pipeline}</option>}
          {library.map((item) => <option key={item.file} value={item.file}>{item.name ?? item.file}{item.valid ? "" : " (invalid)"}</option>)}
        </select>
      </label>
      <label className={s.filter}>Repeat
        <select value={draft.kind} onChange={(event) => update({ kind: event.target.value as Draft["kind"] })}>
          <option value="daily">Every day</option><option value="weekdays">Weekdays</option><option value="interval">Every N hours</option>
        </select>
      </label>
      {draft.kind === "interval"
        ? <label className={s.filter}>Hours <input type="number" min={1} max={168} required value={draft.hours} onChange={(event) => update({ hours: event.target.value })} /></label>
        : <label className={s.filter}>Time of day <input type="time" required value={draft.time} onChange={(event) => update({ time: event.target.value })} /></label>}
      <label className={s.filter}>Time zone <input value={draft.timeZone} onChange={(event) => update({ timeZone: event.target.value })} placeholder={zone} /></label>
      <label className={s.filter}>Max model calls <input type="number" min={1} required value={draft.maxModelCalls} onChange={(event) => update({ maxModelCalls: event.target.value })} /></label>
      <label className={s.filter}>Max minutes <input type="number" min={1} step="any" required value={draft.maxMinutes} onChange={(event) => update({ maxMinutes: event.target.value })} /></label>
      <label className={s.filter}>Max cost ($) <input type="number" min={0} step="any" value={draft.maxCostUsd} placeholder="No cap" onChange={(event) => update({ maxCostUsd: event.target.value })} /></label>
      <label className={s.filter} style={{ gridColumn: "1 / -1" }}>Input
        <textarea rows={2} value={draft.input} placeholder="Leave empty to use the pipeline's saved input" onChange={(event) => update({ input: event.target.value })} style={{ flex: 1 }} />
      </label>
      <label className={s.filter} style={{ gridColumn: "1 / -1" }}>Webhook
        <input type="url" value={draft.webhookUrl} disabled={draft.clearWebhook} style={{ flex: 1 }}
          placeholder={draft.hasWebhook ? "A webhook is set (hidden). Enter a URL to replace it." : "Optional: POSTed when each run finishes"}
          onChange={(event) => update({ webhookUrl: event.target.value })} />
        {draft.hasWebhook && <span><input type="checkbox" checked={draft.clearWebhook} onChange={(event) => update({ clearWebhook: event.target.checked })} /> Remove</span>}
      </label>
      <label className={s.filter}><input type="checkbox" checked={draft.enabled} onChange={(event) => update({ enabled: event.target.checked })} /> Enabled</label>
      <div className={s.actions} style={{ gridColumn: "1 / -1" }}>
        <button type="submit" className={s.button} disabled={busy}>Save schedule</button>
        <button type="button" className={s.button} onClick={() => setDraft(null)}>Cancel</button>
      </div>
    </form>}
    {items && items.length > 0 && <ul className={s.list}>
      {items.map((item) => <li key={item.id} className={s.run} aria-label={`Schedule ${item.name}`}>
        <div className={s.detail} style={{ borderTop: 0 }}>
          <div className={s.title}>
            <strong>{item.name}{item.enabled ? "" : " (paused)"}</strong>
            <small>{item.pipeline} · {describe(item.spec)} ({item.timeZone}) · Limits: {item.budget.maxModelCalls} calls · {Math.round(item.budget.maxDurationMs / 60_000)} min{item.budget.maxCostUsd !== undefined ? ` · $${item.budget.maxCostUsd}` : ""}{item.hasWebhook ? " · webhook" : ""}</small>
          </div>
          <p className={s.note}>
            Next run: {item.enabled ? when(item.nextRunAt, item.timeZone) : "paused"} · Last run: {item.lastRunAt ? `${when(item.lastRunAt, item.timeZone)}${item.lastRunStatus ? ` (${item.lastRunStatus})` : ""}` : "never"}
            {item.last?.outcome === "skipped" ? ` · Skipped ${when(item.last.at, item.timeZone)}: ${item.last.reason ?? ""}` : ""}
          </p>
          <div className={s.actions}>
            <button type="button" className={s.button} disabled={busy} onClick={() => void act(async () => {
              const result = await call<{ schedule: ScheduleView }>({ mode: "schedule-run-now", id: item.id });
              if (result.schedule.last?.outcome === "skipped") throw new Error(`Not started: ${result.schedule.last.reason ?? "unknown reason"}`);
              onRunStarted?.();
            }, "The run could not be started.")}>Run now</button>
            <button type="button" className={s.button} disabled={busy} onClick={() => void act(() => call({ mode: "schedule-save", schedule: { ...toRequest(draftFrom(item)), enabled: !item.enabled } }), "The schedule could not be changed.")}>{item.enabled ? "Disable" : "Enable"}</button>
            <button type="button" className={s.button} onClick={() => void openForm(item)}>Edit</button>
            <button type="button" className={`${s.button} ${s.danger}`} disabled={busy} onClick={() => {
              if (window.confirm(`Delete the schedule "${item.name}"? Its past runs stay in the history.`)) void act(() => call({ mode: "schedule-delete", id: item.id }), "The schedule could not be deleted.");
            }}>Delete</button>
          </div>
        </div>
      </li>)}
    </ul>}
  </section>;
}
