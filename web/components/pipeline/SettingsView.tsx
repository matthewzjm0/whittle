"use client";

import { useRef, useState } from "react";
import { backupFileName, createWorkspaceBackup, readWorkspaceBackup } from "./workspace-backup";
import type { BackupSummary } from "./workspace-backup";
import { defaultWebResearch, webResearchProblem } from "./web-research-settings";
import type { WebResearchSetting } from "./web-research-settings";
import type { Dispatch, SetStateAction } from "react";
import { LIMITS } from "@/lib/pipeline";
import { Field } from "./Field";
import { positiveNumber } from "./studio-helpers";
import { RUN_SETTING_LIMITS } from "./studio-state";
import type { StudioState } from "./studio-state";
import s from "./studio.module.css";

type SettingsViewProps = {
  state: StudioState;
  setState: Dispatch<SetStateAction<StudioState>>;
  busy: boolean;
  setError: (error: string) => void;
  /** Replaces the workspace with a validated backup (the studio also resets undo, selection and run marks). */
  onRestore: (restored: StudioState) => void;
};

/** The Settings tab: workspace-wide run settings. */
/**
 * An optional limit typed as text: what you type stays while it is incomplete ("0", "0.") and only valid values (or
 * an empty field, meaning no limit) are saved. A controlled number field would erase "0" before "0.50" is finished.
 */
function LimitInput({ value, parse, onCommit, disabled, decimal = false }: {
  value: number | undefined; parse: (text: string) => number | undefined; onCommit: (value: number | undefined) => void; disabled: boolean; decimal?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return <input type="text" inputMode={decimal ? "decimal" : "numeric"} placeholder="No limit" disabled={disabled}
    value={draft ?? (value === undefined ? "" : String(value))}
    onChange={(event) => {
      const text = event.target.value;
      setDraft(text);
      const parsed = parse(text);
      if (parsed !== undefined || !text.trim()) onCommit(parsed);
    }}
    onBlur={() => setDraft(null)} />;
}

export function SettingsView({ state, setState, busy, setError, onRestore }: SettingsViewProps) {
  const web = state.webResearch ?? defaultWebResearch();
  const restoreRef = useRef<HTMLInputElement>(null);
  const [pendingRestore, setPendingRestore] = useState<{ state: StudioState; summary: BackupSummary } | null>(null);
  const [backupNote, setBackupNote] = useState("");

  function downloadBackup() {
    try {
      const secrets = [...state.models, ...state.customBlocks].flatMap((item) => item.apiKey ? [item.apiKey] : [])
        .concat(state.webResearch?.apiKey ? [state.webResearch.apiKey] : []);
      const text = createWorkspaceBackup(state, secrets);
      const url = URL.createObjectURL(new Blob([text], { type: "application/json;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url; link.download = backupFileName(); link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      setError(""); setBackupNote("Backup downloaded. It contains your pipelines, chats and settings, but no API keys.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "The backup could not be created.");
    }
  }

  async function chooseRestore(file: File | undefined) {
    if (!file) return;
    try {
      setPendingRestore(readWorkspaceBackup(await file.text()));
      setError(""); setBackupNote("");
    } catch (e) {
      setPendingRestore(null);
      setError(e instanceof Error ? e.message : "This backup could not be read.");
    }
  }

  function confirmRestore() {
    if (!pendingRestore || busy) return;
    const { needsReview } = pendingRestore.summary;
    onRestore(pendingRestore.state);
    setPendingRestore(null);
    setBackupNote(`Workspace restored. Models without a key in this browser need their API keys added again.${needsReview ? ` ${needsReview} pipeline${needsReview === 1 ? "" : "s"} with HTTP or Fetch page blocks ${needsReview === 1 ? "is" : "are"} unsaved until you review and save ${needsReview === 1 ? "it" : "them"}.` : ""}`);
  }
  function updateWeb(patch: Partial<WebResearchSetting>) {
    setState((previous) => {
      const next: WebResearchSetting = { ...(previous.webResearch ?? defaultWebResearch()), ...patch };
      if (next.provider !== "brave") delete next.apiKey;
      return { ...previous, webResearch: next };
    });
  }
  /** Back to "no choice": runs use the server's default search service, if it has one. */
  function followServerDefault() {
    setState((previous) => { const copy = { ...previous }; delete copy.webResearch; return copy; });
  }
  function updateRunSettings(patch: Partial<StudioState["runSettings"]>) {
    setState((previous) => {
      const next: Record<string, unknown> = { ...previous.runSettings, ...patch };
      for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
      return { ...previous, runSettings: next as StudioState["runSettings"] };
    });
  }

  async function setBrowserNotifications(enabled: boolean) {
    if (!enabled) { updateRunSettings({ notifyBrowser: false }); return; }
    if (typeof Notification === "undefined") { setError("This browser does not support notifications."); return; }
    const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
    if (permission !== "granted") { setError("Notifications are blocked for this site. Allow them in the browser's site settings to use this option."); return; }
    updateRunSettings({ notifyBrowser: true });
  }

  return <>
    <div className={s.pageToolbar}>
      <div><span className={s.eyebrow}>WORKSPACE SETTINGS</span><h1>Run settings</h1></div>
    </div>
    <div className={s.settingsScroll}>
      <fieldset disabled={busy} className={`${s.fieldset} ${s.settingsPage}`} aria-label="Global run settings">
    <Field label="Max retries per Check" hint={`Maximum retries after a failed check (up to ${LIMITS.checkRetries}).`}>
      <input type="number" min={1} max={LIMITS.checkRetries} value={state.maxCheckRetries} disabled={busy}
        onChange={(event) => setState((previous) => ({ ...previous, maxCheckRetries: Math.max(1, Math.min(LIMITS.checkRetries, Number(event.target.value) || 1)) }))} />
    </Field>
    <Field label="Response detail" hint="Controls the level of detail requested from models."><select value={state.responseMode} disabled={busy} onChange={(event) => setState((previous) => ({ ...previous, responseMode: event.target.value as StudioState["responseMode"] }))}><option value="minimal">Minimal</option><option value="detailed">Detailed</option></select></Field>
    <label className={s.checkboxField}><input type="checkbox" checked={state.autosavePipelines} disabled={busy}
      onChange={(event) => setState((previous) => ({ ...previous, autosavePipelines: event.target.checked }))} /> Autosave pipelines</label>
    <small className={s.settingsNote}>Pipeline edits are saved about a second after you stop. Imported pipelines stay unsaved until you edit or save them, so you can review them before they can run.</small>
    <fieldset className={s.settingsGroup} aria-label="Workspace backup">
      <legend>Workspace backup</legend>
      <small className={s.settingsNote}>Everything in this browser (pipelines, chats, models, custom blocks, artifacts and settings) in one file, for safekeeping or moving to another browser or the mini PC. API keys are never included.</small>
      <div className={s.backupActions}>
        <button type="button" className={s.ghostButton} disabled={busy} onClick={downloadBackup}>Download backup</button>
        <button type="button" className={s.ghostButton} disabled={busy} onClick={() => restoreRef.current?.click()}>Restore from backup</button>
        <input ref={restoreRef} type="file" accept=".json,application/json" hidden aria-label="Choose workspace backup" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; void chooseRestore(file); }} />
      </div>
      {pendingRestore && <div className={s.restorePreview} role="region" aria-label="Restore preview">
        <strong>Replace this workspace with the backup{pendingRestore.summary.exportedAt ? ` from ${new Date(pendingRestore.summary.exportedAt).toLocaleString()}` : ""}?</strong>
        <ul>
          <li>{pendingRestore.summary.pipelines} pipelines (now {state.pipelines.length})</li>
          <li>{pendingRestore.summary.conversations} conversations (now {state.conversations.length})</li>
          <li>{pendingRestore.summary.models} models, {pendingRestore.summary.customBlocks} custom blocks, {pendingRestore.summary.artifacts} artifacts</li>
          {pendingRestore.summary.needsReview > 0 && <li>{pendingRestore.summary.needsReview} pipeline{pendingRestore.summary.needsReview === 1 ? "" : "s"} with HTTP or Fetch page blocks will need review before running</li>}
        </ul>
        <small>Everything currently in this browser is replaced. Download a backup first if you might want it back. Keys for models that are also here are kept; others must be added again.</small>
        <div className={s.backupActions}>
          <button type="button" className={s.primaryButton} disabled={busy} onClick={confirmRestore}>Replace workspace</button>
          <button type="button" className={s.ghostButton} onClick={() => setPendingRestore(null)}>Cancel</button>
        </div>
      </div>}
      {backupNote && <small className={s.settingsNote} aria-live="polite">{backupNote}</small>}
    </fieldset>
    <fieldset className={s.settingsGroup} aria-label="Web research">
      <legend>Web research</legend>
      <small className={s.settingsNote}>Lets Model blocks search the web and read pages on their own when they need information. Turn it off per block under Tools. Each search and page counts toward run limits.</small>
      <Field label="Search service" hint="SearXNG is free and can run on your own machine; Brave Search needs an API key.">
        <select value={state.webResearch?.provider ?? "default"} disabled={busy}
          onChange={(event) => event.target.value === "default" ? followServerDefault() : updateWeb({ provider: event.target.value as WebResearchSetting["provider"] })}>
          <option value="default">Server default (off unless the server has one)</option><option value="none">Off</option><option value="searxng">SearXNG</option><option value="brave">Brave Search</option>
        </select>
      </Field>
      {web.provider === "searxng" && <Field label="SearXNG address" hint="For example http://localhost:8888 (a SearXNG on this machine needs PIPELINE_ALLOW_LOOPBACK=true) or an https:// address. The instance must allow the JSON format.">
        <input type="url" inputMode="url" placeholder="http://localhost:8888" value={web.baseUrl} disabled={busy} maxLength={2048} onChange={(event) => updateWeb({ baseUrl: event.target.value })} />
      </Field>}
      {web.provider === "brave" && <Field label="Brave Search API key" hint="Kept in this page only, never saved; re-enter it after a reload.">
        <input type="password" autoComplete="off" value={web.apiKey ?? ""} disabled={busy} onChange={(event) => updateWeb({ apiKey: event.target.value })} />
      </Field>}
      {web.provider !== "none" && webResearchProblem(web) && <small className={s.settingsNote} role="alert">{webResearchProblem(web)}</small>}
    </fieldset>
    <fieldset className={s.settingsGroup} aria-label="Background runs">
      <legend>Background runs</legend>
      <label className={s.checkboxField}><input type="checkbox" checked={state.runSettings.background} disabled={busy}
        onChange={(event) => updateRunSettings({ background: event.target.checked })} /> Run pipeline chats in the background</label>
      <small className={s.settingsNote}>The server keeps running the pipeline if you close or reload this tab, and the reply appears when you come back. History (without API keys) is saved on the server in its run history folder. The limits below apply to every pipeline run, in the background or not.</small>
      <Field label="Run cost limit (USD)" hint="Stops a run once its cost reaches this. Needs provider-reported cost or per-token prices on each model; otherwise the run stops at its first model call. Leave empty for no limit.">
        <LimitInput decimal value={state.runSettings.maxCostUsd} disabled={busy}
          parse={(text) => positiveNumber(text, RUN_SETTING_LIMITS.maxCostUsd, false)} onCommit={(maxCostUsd) => updateRunSettings({ maxCostUsd })} />
      </Field>
      <Field label="Run model-call limit" hint={`Stops a run before it makes more model calls than this (up to ${LIMITS.pipelineModelCalls}).`}>
        <LimitInput value={state.runSettings.maxModelCalls} disabled={busy}
          parse={(text) => positiveNumber(text, RUN_SETTING_LIMITS.maxModelCalls, true)} onCommit={(maxModelCalls) => updateRunSettings({ maxModelCalls })} />
      </Field>
      <Field label="Run time limit (minutes)" hint="Stops a run after this much wall-clock time. Leave empty for the server's default (12 hours unless WHITTLE_RUN_MAX_TIME says otherwise).">
        <LimitInput value={state.runSettings.maxDurationMinutes} disabled={busy}
          parse={(text) => positiveNumber(text, RUN_SETTING_LIMITS.maxDurationMinutes, true)} onCommit={(maxDurationMinutes) => updateRunSettings({ maxDurationMinutes })} />
      </Field>
      <Field label="Completion webhook URL" hint="Optional HTTPS URL that receives a JSON summary (status, cost, the first 2000 characters of the output) when a background run finishes, e.g. an ntfy.sh topic or a chat webhook. Saved in this browser, never in backups.">
        <input type="url" inputMode="url" placeholder="https://..." maxLength={2048} value={state.runSettings.webhookUrl ?? ""} disabled={busy}
          onChange={(event) => updateRunSettings({ webhookUrl: event.target.value.trim() || undefined })} />
      </Field>
      <label className={s.checkboxField}><input type="checkbox" checked={state.runSettings.notifyBrowser} disabled={busy}
        onChange={(event) => { void setBrowserNotifications(event.target.checked); }} /> Browser notification when a background run finishes</label>
    </fieldset>
    <details><summary>Advanced</summary>
    <Field label="Output token reservation" hint="Auto reserves up to 4096 tokens per pipeline call (at most half the model window), or 512 for Minimal / 4096 for Detailed direct chat, clamped to estimated remaining context. Longer pipeline outputs can increase costs. Manual uses the specified maximum."><select value={state.outputTokensMode} disabled={busy} onChange={(event) => setState((previous) => ({ ...previous, outputTokensMode: event.target.value as StudioState["outputTokensMode"] }))}><option value="auto">Auto (as needed)</option><option value="manual">Manual</option></select></Field>
    <Field label="Provider timeout" hint="Maximum wait for a single provider response, including thinking time. Free model pools can exceed two minutes on large generations; raise this if blocks fail after exactly 120s."><select value={state.providerTimeoutMs} disabled={busy} onChange={(event) => setState((previous) => ({ ...previous, providerTimeoutMs: Number(event.target.value) }))}><option value={LIMITS.providerTimeoutMs}>2 minutes (default)</option><option value={300000}>5 minutes</option><option value={LIMITS.providerTimeoutMaxMs}>10 minutes</option></select></Field>
    {state.outputTokensMode === "manual" && <Field label="Maximum output tokens" hint="Manual output cap for each request, shared by Pipeline and Chat."><input type="number" min={1} max={LIMITS.outputTokens} value={state.maxOutputTokens} disabled={busy} onChange={(event) => setState((previous) => ({ ...previous, maxOutputTokens: Math.max(1, Math.min(LIMITS.outputTokens, Number(event.target.value) || 1)) }))} /></Field>}
    </details>
      </fieldset>
    </div>
  </>;
}
