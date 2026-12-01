import { checkSecrets } from "./file-export/safety";
import { FileExportError } from "./file-export/model";
import { restoreState, serializeState } from "./studio-state";
import type { StudioState } from "./studio-state";

/**
 * Whole-workspace backup: pipelines, chats, models (without keys), custom blocks (without keys), artifacts and
 * settings in one file, for moving to another browser or machine. API keys are never written.
 */
export const WORKSPACE_BACKUP_FORMAT = "whittle.workspace";
export const WORKSPACE_BACKUP_VERSION = 1;
export const WORKSPACE_BACKUP_MAX_CHARS = 24 * 1024 * 1024;

export class WorkspaceBackupError extends Error {}

export type BackupSummary = { pipelines: number; conversations: number; models: number; customBlocks: number; artifacts: number; needsReview: number; exportedAt?: string };

/** Pipelines with HTTP API or Fetch page blocks can send data to other hosts, so they are reviewed before they run. */
export function sendsData(pipeline: Pick<StudioState["pipelines"][number], "graph">, blocks: StudioState["customBlocks"]): boolean {
  return pipeline.graph.nodes.some((node) => {
    if (node.type !== "custom") return false;
    const kind = blocks.find((block) => block.id === node.customBlockId)?.action.kind;
    return kind === "http" || kind === "fetch";
  });
}

export function summarize(state: StudioState, exportedAt?: string): BackupSummary {
  return {
    pipelines: state.pipelines.length, conversations: state.conversations.length, models: state.models.length,
    customBlocks: state.customBlocks.length, artifacts: state.artifacts.length,
    needsReview: state.pipelines.filter((pipeline) => pipeline.saved && sendsData(pipeline, state.customBlocks)).length,
    ...(exportedAt ? { exportedAt } : {}),
  };
}

/**
 * Serializes the workspace without any keys. Refuses if one of your configured keys still appears anywhere (for
 * example pasted into a chat). Only real keys are checked: chats about code often contain "api_key = ..." text.
 */
export function createWorkspaceBackup(state: StudioState, secrets: readonly string[], now = new Date()): string {
  const workspace = JSON.parse(serializeState(state, false)) as Record<string, unknown>;
  // A webhook URL often carries a token (ntfy topics, chat webhooks): like keys, it stays in this browser only.
  const runSettings = workspace.runSettings as Record<string, unknown> | undefined;
  if (runSettings) delete runSettings.webhookUrl;
  const text = JSON.stringify({ format: WORKSPACE_BACKUP_FORMAT, version: WORKSPACE_BACKUP_VERSION, exportedAt: now.toISOString(), workspace }, null, 2);
  try { checkSecrets([text], secrets, { patterns: false }); }
  catch (error) {
    if (error instanceof FileExportError) throw new WorkspaceBackupError("Backup blocked: one of your API keys appears in the workspace (for example in a chat message or prompt). Remove it and try again.");
    throw error;
  }
  return text;
}

export function backupFileName(now = new Date()): string {
  return `whittle-workspace-${now.toISOString().slice(0, 10)}.json`;
}

/** Parses and fully validates a backup with the same rules as browser storage. Nothing is applied yet. */
export function readWorkspaceBackup(text: string): { state: StudioState; summary: BackupSummary } {
  if (text.length > WORKSPACE_BACKUP_MAX_CHARS) throw new WorkspaceBackupError("This backup is larger than 24 MiB.");
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new WorkspaceBackupError("This file is not valid JSON."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new WorkspaceBackupError("This is not a Whittle workspace backup.");
  const record = parsed as Record<string, unknown>;
  if (record.format !== WORKSPACE_BACKUP_FORMAT) {
    throw new WorkspaceBackupError(record.format === "whittle.pipeline" ? "This is a single pipeline file. Use Import pipeline on the Pipelines tab instead." : "This is not a Whittle workspace backup.");
  }
  if (record.version !== WORKSPACE_BACKUP_VERSION) throw new WorkspaceBackupError(`Unsupported backup version: ${String(record.version)}.`);
  let state: StudioState;
  try { state = restoreState(JSON.stringify(record.workspace)); }
  catch { throw new WorkspaceBackupError("This backup is damaged or from an incompatible version of Whittle."); }
  // restoreState keeps a model key if one is present; a backup never legitimately has one.
  state = { ...state, models: state.models.map(({ apiKey: _dropped, ...model }) => { void _dropped; return model; }) };
  return { state, summary: summarize(state, typeof record.exportedAt === "string" ? record.exportedAt : undefined) };
}

/**
 * The workspace after restoring: the backup replaces everything, but keys already in this browser are kept for
 * models with the same id and endpoint, so a restore on the same browser does not ask for keys again. Pipelines with
 * HTTP API or Fetch page blocks come back unsaved, like imports, because a backup may come from someone else.
 */
export function applyWorkspaceBackup(current: StudioState, restored: StudioState): StudioState {
  return {
    ...restored,
    pipelines: restored.pipelines.map((pipeline) => pipeline.saved && sendsData(pipeline, restored.customBlocks) ? { ...pipeline, saved: false } : pipeline),
    models: restored.models.map((model) => {
      const existing = current.models.find((item) => item.id === model.id && item.baseUrl === model.baseUrl && item.apiKey);
      return existing ? { ...model, apiKey: existing.apiKey } : model;
    }),
  };
}
