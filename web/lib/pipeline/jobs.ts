// Server-only background runs. Not exported from ./index (that entry stays browser-safe).
//
// A background run keeps executing after the browser tab that started it closes. Its request
// (including model API keys) lives only in this process's memory while it runs. The run's
// history (status, events, output, usage) is saved as one JSON file per run in the runs folder
// so it survives a server restart; nothing in those files contains API keys. A run that was in
// progress when the server stopped is marked "interrupted" on the next start.
//
// Resuming: while a run executes, the runner's latest checkpoint (scheduler state after the last
// completed block; text and counters only, no keys) is saved with the run, together with a hash
// of the keyless request (graph, custom blocks, models without keys, input, settings). An
// interrupted run with a checkpoint is "resumable": the client resends the full request, keys
// included, and if its hash matches the run continues under the same id from that checkpoint,
// with its budget spend carried over. A block that was mid-call when the server died is not in
// the checkpoint and runs again, so that call may be billed twice. The spend carried over is the
// last one saved, which already counts such calls, so caps stay conservative.
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { AgentTools, Complete, CustomBlockDefinition, CustomHttp, PipelineEvent, PipelineGraph, StudioModel, TokenUsage } from "./types";
import { PipelineError, safeError } from "./limits";
import { runPipeline } from "./runner";
import { reachableNodes } from "./reach";
import { validateRequest } from "./validation";
import { validateRunBudget, withRunBudget } from "./budget";
import { normalizeGraph } from "./research";
import type { WebResearchConfig } from "./research";
import type { BudgetSpend, RunBudget } from "./budget";
import { parseCustomEndpoint } from "./endpoint";
import { CHECKPOINT_MAX_CHARS, decodeCheckpoint } from "./checkpoint";
import type { RunCheckpoint } from "./checkpoint";

export type RunStatus = "running" | "completed" | "failed" | "stopped" | "interrupted";

export type RunEvent = PipelineEvent & { seq: number; at: number };

export type RunSummary = {
  id: string;
  status: RunStatus;
  pipelineName: string;
  pipelineId?: string;
  conversationId?: string;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  /** First characters of the input, for lists. */
  inputPreview: string;
  budget: RunBudget;
  spend: BudgetSpend;
  output?: string;
  /** Why a run ended early: a budget cap (cost, model calls, time) or the user. */
  stoppedBy?: "budget" | "user";
  /** Set in lists when output was cut to a preview. */
  outputTruncated?: boolean;
  error?: string;
  usage?: TokenUsage;
  eventCount: number;
  notify?: { webhook: boolean; error?: string; sentAt?: number };
  /** False when the runs folder is unavailable and history lives in memory only. */
  persisted: boolean;
  /** Interrupted with a saved checkpoint: resend the same request with `run-resume` to continue. */
  resumable?: boolean;
  /** How many times this run was resumed after a restart. */
  resumed?: number;
  /** Reserved output tokens per model call, as started; a resume must resend the same value. */
  maxOutputTokens?: number;
};

type RunRecord = RunSummary & {
  input: string;
  events: RunEvent[];
  webhookUrl?: string;
  checkpoint?: RunCheckpoint;
  requestHash?: string;
};

export type RunStartRequest = {
  graph: PipelineGraph;
  models: StudioModel[];
  customBlocks?: CustomBlockDefinition[];
  input: string;
  maxOutputTokens: number;
  maxCheckRetries?: number;
  timeoutMs?: number;
  budget?: RunBudget;
  /** Search provider for the built-in web tools (the Brave key is memory-only, like model keys). */
  webResearch?: WebResearchConfig;
  pipelineName: string;
  pipelineId?: string;
  conversationId?: string;
  webhookUrl?: string;
  /** Optional client-chosen ID, so a client can record the run before the start request returns. */
  runId?: string;
};

export const RUN_LIMITS = {
  /** Runs executing at once in one server process. */
  concurrent: 4,
  /** Finished runs kept in history (memory and disk); older ones are pruned. */
  retained: 100,
  /** Events kept per run in memory; older ones are dropped and the count still advances. */
  eventsInMemory: 2000,
  /** Events saved to disk per run, each with outputs clipped. */
  eventsOnDisk: 500,
  eventCharsOnDisk: 32_768,
  /** Events returned per status poll. */
  eventsPerPoll: 200,
  inputPreviewChars: 280,
  listOutputChars: 600,
  labelChars: 128,
  webhookOutputChars: 2000,
  persistDebounceMs: 1500,
  /** Finished runs younger than this are never pruned, so clients can still collect them. */
  pruneGraceMs: 10 * 60 * 1000,
} as const;

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function clip(text: string | undefined, max: number): string | undefined {
  if (text === undefined || text.length <= max) return text;
  return `${text.slice(0, max)}\n… [truncated ${text.length - max} characters in saved history]`;
}

function diskEvent(event: RunEvent): RunEvent {
  // The final result is the reply a reconnecting client delivers; never clip it.
  if (event.type === "complete") return event;
  return {
    ...event,
    ...(event.output === undefined ? {} : { output: clip(event.output, RUN_LIMITS.eventCharsOnDisk) }),
    ...(event.messages === undefined ? {} : {
      messages: event.messages.map((message) => ({ role: message.role, content: clip(message.content, RUN_LIMITS.eventCharsOnDisk / 4) ?? "" })),
    }),
  };
}

function summarize(record: RunRecord): RunSummary {
  const summary: RunSummary & Partial<Pick<RunRecord, "input" | "events" | "webhookUrl" | "checkpoint" | "requestHash">> = { ...record };
  delete summary.input;
  delete summary.events;
  delete summary.webhookUrl;
  delete summary.checkpoint;
  delete summary.requestHash;
  return summary;
}

function text(value: unknown, max: number, min = 0): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max;
}

/** Validates a run-start body. Model and graph rules are exactly those of a streamed pipeline run. */
export function validateRunStart(value: Record<string, unknown>): RunStartRequest {
  const allowed = ["mode", "graph", "models", "input", "maxOutputTokens", "customBlocks", "maxCheckRetries", "timeoutMs",
    "budget", "webResearch", "pipelineName", "pipelineId", "conversationId", "webhookUrl", "runId"];
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new PipelineError("request");
  if (!text(value.pipelineName, RUN_LIMITS.labelChars)
    || !(value.pipelineId === undefined || text(value.pipelineId, RUN_LIMITS.labelChars, 1))
    || !(value.conversationId === undefined || text(value.conversationId, RUN_LIMITS.labelChars, 1))
    || !(value.webhookUrl === undefined || text(value.webhookUrl, 2048, 1))
    || !(value.runId === undefined || (typeof value.runId === "string" && RUN_ID.test(value.runId)))) throw new PipelineError("request");
  if (value.webhookUrl !== undefined) parseCustomEndpoint(value.webhookUrl as string);
  const budget = validateRunBudget(value.budget);
  const { graph, models, input, maxOutputTokens, customBlocks, maxCheckRetries, timeoutMs, webResearch } = value;
  const pipeline = validateRequest({
    mode: "pipeline", graph, models, input, maxOutputTokens,
    ...(webResearch === undefined ? {} : { webResearch }),
    ...(customBlocks === undefined ? {} : { customBlocks }),
    ...(maxCheckRetries === undefined ? {} : { maxCheckRetries }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  if (pipeline.mode !== "pipeline") throw new PipelineError("request");
  if (reachableNodes(pipeline.graph).some((node) => node.type === "delegated")) throw new PipelineError("legacyTeam");
  return {
    graph: pipeline.graph, models: pipeline.models, input: pipeline.input, maxOutputTokens: pipeline.maxOutputTokens,
    ...(pipeline.customBlocks === undefined ? {} : { customBlocks: pipeline.customBlocks }),
    ...(pipeline.maxCheckRetries === undefined ? {} : { maxCheckRetries: pipeline.maxCheckRetries }),
    ...(pipeline.timeoutMs === undefined ? {} : { timeoutMs: pipeline.timeoutMs }),
    ...(pipeline.webResearch === undefined ? {} : { webResearch: pipeline.webResearch }),
    budget,
    pipelineName: (value.pipelineName as string).trim() || "Untitled pipeline",
    ...(value.pipelineId === undefined ? {} : { pipelineId: value.pipelineId as string }),
    ...(value.conversationId === undefined ? {} : { conversationId: value.conversationId as string }),
    ...(value.webhookUrl === undefined ? {} : { webhookUrl: value.webhookUrl as string }),
    ...(value.runId === undefined ? {} : { runId: value.runId as string }),
  };
}

/** Sorted-key JSON, so the hash does not depend on property order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Field names that hold credentials; their values never enter the hash (rotating a key keeps a run resumable). */
const SECRET_FIELD = /^(?:apiKey|secret|password|token|accessToken)$/i;

/** Drops secrets: API keys anywhere, and header values (their names stay part of the hash). */
function keyless(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(keyless);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_FIELD.test(key)) continue;
    out[key] = key === "headers" && item && typeof item === "object" && !Array.isArray(item) ? Object.keys(item).sort() : keyless(item);
  }
  return out;
}

/** The graph as the runner sees it: canvas positions and wire curves do not change what a run computes. */
function executableGraph(graph: PipelineGraph): unknown {
  return {
    // Normalized: an Agent block and the equivalent Model block with file tools hash the same.
    nodes: normalizeGraph(graph).nodes.map((node) => {
      const copy: Partial<typeof node> = { ...node };
      delete copy.x;
      delete copy.y;
      return copy;
    }),
    edges: graph.edges.map((edge) => {
      const copy: Partial<typeof edge> = { ...edge };
      delete copy.curve;
      return copy;
    }),
  };
}

/**
 * Hash of everything that decides what a run computes, without keys: graph, custom blocks,
 * models, input and run settings. A resume is only accepted when the resent request matches.
 * Run limits are not part of it (a resume keeps the limits the run started with), nor is the
 * provider timeout or the webhook.
 */
export function runRequestHash(request: RunStartRequest): string {
  return createHash("sha256").update(canonical(keyless({
    graph: executableGraph(request.graph), customBlocks: request.customBlocks ?? [], models: request.models, input: request.input,
    maxOutputTokens: request.maxOutputTokens, maxCheckRetries: request.maxCheckRetries,
    // Provider and address only: keyless() drops the Brave key, so rotating it keeps a run resumable.
    webResearch: request.webResearch,
  }))).digest("hex");
}

/** Saved spend read back from disk is untrusted; anything malformed makes the run not resumable. */
function validateSpend(value: unknown): BudgetSpend {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PipelineError("checkpoint");
  const { cost, costKnown, modelCalls, elapsedMs } = value as Record<string, unknown>;
  const finite = (item: unknown): item is number => typeof item === "number" && Number.isFinite(item) && item >= 0;
  if (!finite(cost) || typeof costKnown !== "boolean" || !Number.isSafeInteger(modelCalls) || (modelCalls as number) < 0
    || !finite(elapsedMs)) throw new PipelineError("checkpoint");
  return { cost, costKnown, modelCalls: modelCalls as number, elapsedMs };
}

export function validateRunId(value: unknown): string {
  if (typeof value !== "string" || !RUN_ID.test(value)) throw new PipelineError("request");
  return value;
}

export type RunManagerOptions = {
  /** Folder for run history; null keeps history in memory only. */
  dir: string | null;
  /** Builds the model adapter for a run (lets a request-specific timeout apply). */
  complete: (timeoutMs?: number) => Complete;
  customHttp: CustomHttp;
  agentTools?: () => Promise<AgentTools | undefined>;
  now?: () => number;
  concurrent?: number;
  retained?: number;
  pruneGraceMs?: number;
};

type Live = { controller: AbortController; done: Promise<void> };

export class RunManager {
  private readonly records = new Map<string, RunRecord>();
  private readonly live = new Map<string, Live>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly saving = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private persisted = false;
  private loaded: Promise<void> | undefined;

  constructor(private readonly options: RunManagerOptions) {
    this.now = options.now ?? Date.now;
  }

  /** Loads saved history once. Runs that were still "running" on disk are marked interrupted. */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      if (!this.options.dir) return;
      try {
        await fs.mkdir(this.options.dir, { recursive: true });
        this.persisted = true;
      } catch {
        return;
      }
      let names: string[] = [];
      try { names = await fs.readdir(this.options.dir); } catch { return; }
      for (const name of names) {
        const id = name.endsWith(".json") ? name.slice(0, -5) : "";
        if (!RUN_ID.test(id)) continue;
        try {
          const raw = JSON.parse(await fs.readFile(path.join(this.options.dir, name), "utf8")) as RunRecord;
          if (!raw || raw.id !== id || typeof raw.status !== "string" || !Array.isArray(raw.events)) continue;
          if (raw.status === "running") {
            raw.status = "interrupted";
            const resumable = raw.checkpoint !== undefined && typeof raw.requestHash === "string";
            raw.resumable = resumable;
            raw.error = resumable
              ? "The server stopped while this run was in progress. Resume it to continue from the last completed block."
              : "The server stopped while this run was in progress. Start it again to re-run it from the beginning.";
            raw.finishedAt = raw.updatedAt;
            this.records.set(id, { ...raw, persisted: true });
            await this.save(id);
          } else {
            this.records.set(id, { ...raw, persisted: true });
          }
        } catch { /* An unreadable history file is skipped, never deleted. */ }
      }
      await this.prune();
    })();
    return this.loaded;
  }

  /** Newest first. Outputs are cut to a preview; fetch one run for its full output. */
  list(): RunSummary[] {
    return [...this.records.values()].sort((a, b) => b.createdAt - a.createdAt).map((record) => {
      const summary = summarize(record);
      return summary.output !== undefined && summary.output.length > RUN_LIMITS.listOutputChars
        ? { ...summary, output: summary.output.slice(0, RUN_LIMITS.listOutputChars), outputTruncated: true }
        : summary;
    });
  }

  get(id: string, after = 0): { run: RunSummary; events: RunEvent[]; input: string } | undefined {
    const record = this.records.get(id);
    if (!record) return undefined;
    const events = record.events.filter((event) => event.seq > after).slice(0, RUN_LIMITS.eventsPerPoll);
    return { run: summarize(record), events, input: record.input };
  }

  running(): number {
    return this.live.size;
  }

  async start(request: RunStartRequest): Promise<RunSummary> {
    await this.load();
    if (this.live.size >= (this.options.concurrent ?? RUN_LIMITS.concurrent)) throw new PipelineError("runBusy");
    if (request.runId && this.records.has(request.runId)) throw new PipelineError("request");
    const id = request.runId ?? randomUUID();
    const at = this.now();
    const record: RunRecord = {
      id, status: "running", pipelineName: request.pipelineName,
      ...(request.pipelineId ? { pipelineId: request.pipelineId } : {}),
      ...(request.conversationId ? { conversationId: request.conversationId } : {}),
      createdAt: at, updatedAt: at,
      input: request.input,
      inputPreview: request.input.slice(0, RUN_LIMITS.inputPreviewChars),
      budget: request.budget ?? {},
      spend: { cost: 0, costKnown: true, modelCalls: 0, elapsedMs: 0 },
      eventCount: 0, events: [],
      ...(request.webhookUrl ? { webhookUrl: request.webhookUrl, notify: { webhook: true } } : {}),
      persisted: this.persisted,
      maxOutputTokens: request.maxOutputTokens,
      requestHash: runRequestHash(request),
    };
    this.records.set(id, record);
    const controller = new AbortController();
    const done = this.execute(record, request, controller.signal).finally(() => { this.live.delete(id); });
    this.live.set(id, { controller, done });
    this.schedule(id);
    return summarize(record);
  }

  /**
   * Continues an interrupted run from its saved checkpoint. The request must be resent in full
   * (keys were never stored) and must match the original by hash. The run keeps its id, its
   * events continue, and its original budget applies with the spend before the restart counted.
   */
  async resume(id: string, request: RunStartRequest): Promise<RunSummary> {
    await this.load();
    const record = this.records.get(id);
    if (!record) throw new PipelineError("runMissing");
    if (this.live.has(id) || record.status !== "interrupted" || !record.resumable || !record.checkpoint || !record.requestHash) {
      throw new PipelineError("runNotResumable");
    }
    if (runRequestHash(request) !== record.requestHash) throw new PipelineError("runMismatch");
    if (this.live.size >= (this.options.concurrent ?? RUN_LIMITS.concurrent)) throw new PipelineError("runBusy");
    const checkpoint = record.checkpoint;
    // Fail before changing the record if the saved state is unusable.
    if (JSON.stringify(checkpoint).length > CHECKPOINT_MAX_CHARS) throw new PipelineError("checkpoint");
    decodeCheckpoint(checkpoint, new Set(request.graph.nodes.map((node) => node.id)));
    const spend = validateSpend(record.spend);
    let budget: RunBudget;
    try { budget = validateRunBudget(record.budget); } catch { throw new PipelineError("checkpoint"); }
    record.spend = spend;
    record.budget = budget;
    record.status = "running";
    record.resumable = false;
    record.resumed = (record.resumed ?? 0) + 1;
    delete record.error;
    delete record.finishedAt;
    delete record.stoppedBy;
    record.updatedAt = this.now();
    if (request.webhookUrl) { record.webhookUrl = request.webhookUrl; record.notify = { webhook: true }; }
    const controller = new AbortController();
    const done = this.execute(record, { ...request, budget }, controller.signal, checkpoint)
      .finally(() => { this.live.delete(id); });
    this.live.set(id, { controller, done });
    this.schedule(id);
    return summarize(record);
  }

  /** Stops a running run. Returns false when it is not running (including one that has just finished). */
  stop(id: string): boolean {
    const live = this.live.get(id);
    if (!live || this.records.get(id)?.status !== "running") return false;
    live.controller.abort();
    return true;
  }

  async remove(id: string): Promise<boolean> {
    if (this.live.has(id) || this.records.get(id)?.status === "running") throw new PipelineError("runActive");
    return this.forget(id);
  }

  private async forget(id: string): Promise<boolean> {
    if (!this.records.delete(id)) return false;
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
    await this.saving.get(id)?.catch(() => {});
    if (this.options.dir && this.persisted) await fs.rm(path.join(this.options.dir, `${id}.json`), { force: true }).catch(() => {});
    return true;
  }

  /** Resolves when the run settles; for tests and shutdown. */
  async settled(id: string): Promise<void> {
    await this.live.get(id)?.done;
  }

  private push(record: RunRecord, event: PipelineEvent): void {
    record.eventCount += 1;
    record.events.push({ ...event, seq: record.eventCount, at: this.now() });
    if (record.events.length > RUN_LIMITS.eventsInMemory) record.events.splice(0, record.events.length - RUN_LIMITS.eventsInMemory);
    record.updatedAt = this.now();
  }

  private async execute(record: RunRecord, request: RunStartRequest, stopSignal: AbortSignal, resumeFrom?: RunCheckpoint): Promise<void> {
    const budget = withRunBudget(this.options.complete(request.timeoutMs), request.budget ?? {}, stopSignal, this.now,
      resumeFrom ? record.spend : undefined);
    try {
      const agentTools = await this.options.agentTools?.();
      for await (const event of runPipeline({
        graph: request.graph, models: request.models, input: request.input, maxOutputTokens: request.maxOutputTokens,
        ...(request.customBlocks ? { customBlocks: request.customBlocks } : {}),
        ...(request.maxCheckRetries === undefined ? {} : { maxCheckRetries: request.maxCheckRetries }),
        complete: budget.complete, customHttp: this.options.customHttp,
        ...(agentTools ? { agentTools } : {}),
        ...(request.webResearch ? { webResearch: request.webResearch } : {}),
        signal: budget.signal,
        // Checkpoints only help when history is on disk: a memory-only manager never outlives a restart.
        ...(this.options.dir && this.persisted ? {
          onCheckpoint: (checkpoint: RunCheckpoint) => {
            record.checkpoint = checkpoint;
            record.spend = budget.spent();
            // Saved at once (saves are serialized per run), so spend recorded before a crash is never lost and a
            // resumed run's caps count it. Only calls still in flight when the server died can go uncounted.
            void this.save(record.id);
          },
        } : {}),
        ...(resumeFrom ? { resumeFrom } : {}),
      })) {
        const stopped = budget.stopReason();
        const final = event.type === "error" && stopped ? { ...event, error: stopped.message } : event;
        this.push(record, final);
        record.spend = budget.spent();
        if (final.type === "complete") {
          record.status = "completed";
          record.output = final.output;
          if (final.usage) record.usage = final.usage;
        } else if (final.type === "error") {
          record.status = stopSignal.aborted && !stopped ? "stopped" : "failed";
          record.error = stopSignal.aborted && !stopped ? "Stopped by user. No further pipeline steps ran." : final.error;
          if (stopped) record.stoppedBy = "budget";
          else if (stopSignal.aborted) record.stoppedBy = "user";
        }
        this.schedule(record.id);
      }
      if (record.status === "running") {
        record.status = "failed";
        record.error = "The run ended without a result.";
      }
    } catch (error) {
      record.status = stopSignal.aborted ? "stopped" : "failed";
      record.error = safeError(budget.stopReason() ?? error).message;
      if (budget.stopReason()) record.stoppedBy = "budget";
      else if (stopSignal.aborted) record.stoppedBy = "user";
    } finally {
      budget.dispose();
      record.spend = budget.spent();
      // Only an interrupted run needs its checkpoint; a settled one never resumes.
      delete record.checkpoint;
      record.finishedAt = this.now();
      record.updatedAt = record.finishedAt;
      await this.notify(record);
      // A finished run no longer needs full intermediate outputs in memory; keep what the disk copy keeps.
      record.events = record.events.slice(-RUN_LIMITS.eventsOnDisk).map(diskEvent);
      await this.save(record.id);
      await this.prune();
    }
  }

  private async notify(record: RunRecord): Promise<void> {
    if (!record.webhookUrl) return;
    const payload = {
      event: "whittle.run.finished",
      runId: record.id,
      status: record.status,
      pipelineName: record.pipelineName,
      createdAt: new Date(record.createdAt).toISOString(),
      finishedAt: new Date(record.finishedAt ?? this.now()).toISOString(),
      elapsedMs: record.spend.elapsedMs,
      modelCalls: record.spend.modelCalls,
      ...(record.spend.costKnown ? { costUsd: record.spend.cost } : {}),
      ...(record.error ? { error: record.error } : {}),
      ...(record.output !== undefined ? { outputPreview: record.output.slice(0, RUN_LIMITS.webhookOutputChars) } : {}),
    };
    try {
      // The same guarded HTTP client as custom blocks: HTTPS public hosts only, DNS pinning, no redirects, timeout.
      await this.options.customHttp({
        definition: { id: "run-webhook", name: "Run webhook", action: { kind: "http", method: "POST", url: record.webhookUrl, bodyTemplate: "{{value}}" } },
        input: "", value: JSON.stringify(payload), variables: new Map(), signal: AbortSignal.timeout(30_000),
      });
      record.notify = { webhook: true, sentAt: this.now() };
    } catch (error) {
      record.notify = { webhook: true, error: safeError(error).message };
    }
  }

  private schedule(id: string): void {
    if (!this.options.dir || !this.persisted || this.timers.has(id)) return;
    const timer = setTimeout(() => { this.timers.delete(id); void this.save(id); }, RUN_LIMITS.persistDebounceMs);
    (timer as { unref?: () => void }).unref?.();
    this.timers.set(id, timer);
  }

  /** Saves are chained per run so a debounced write can never overtake or interleave with the final one. */
  private save(id: string): Promise<void> {
    const timer = this.timers.get(id);
    if (timer) { clearTimeout(timer); this.timers.delete(id); }
    const previous = this.saving.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => this.write(id));
    this.saving.set(id, next);
    void next.finally(() => { if (this.saving.get(id) === next) this.saving.delete(id); });
    return next;
  }

  private async write(id: string): Promise<void> {
    const record = this.records.get(id);
    if (!record || !this.options.dir || !this.persisted) return;
    const stored: Omit<RunRecord, "webhookUrl"> & { webhookUrl?: string } = {
      ...record,
      events: record.events.slice(-RUN_LIMITS.eventsOnDisk).map(diskEvent),
    };
    // The webhook URL can carry a token in its path or query; it is only needed while the run is live.
    delete stored.webhookUrl;
    const file = path.join(this.options.dir, `${id}.json`);
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify(stored), "utf8");
      // Deleted while writing: drop the snapshot instead of resurrecting the file.
      if (!this.records.has(id)) { await fs.rm(temp, { force: true }); return; }
      await fs.rename(temp, file);
    } catch {
      record.persisted = false;
      await fs.rm(temp, { force: true }).catch(() => {});
    }
  }

  private async prune(): Promise<void> {
    const limit = this.options.retained ?? RUN_LIMITS.retained;
    const now = this.now();
    // Oldest by finish time goes first. Live runs (still notifying or saving) and runs that finished in the
    // last few minutes are never pruned, so a long run is not deleted the moment it completes.
    const finished = [...this.records.values()]
      .filter((record) => record.status !== "running" && !this.live.has(record.id) && now - (record.finishedAt ?? record.updatedAt) >= (this.options.pruneGraceMs ?? RUN_LIMITS.pruneGraceMs))
      .sort((a, b) => (b.finishedAt ?? b.updatedAt) - (a.finishedAt ?? a.updatedAt));
    const surplus = this.records.size - limit;
    if (surplus <= 0) return;
    for (const record of finished.slice(-surplus)) {
      // forget() awaits file removal, so a run picked above may have been resumed in the meantime: check again.
      const current = this.records.get(record.id);
      if (!current || current.status === "running" || this.live.has(record.id)) continue;
      await this.forget(record.id);
    }
  }
}

/** Run history folder: PIPELINE_RUNS_DIR, else ".pipeline-runs" beside the server's start directory. */
export function runsDirectory(): string {
  const configured = process.env.PIPELINE_RUNS_DIR;
  return path.resolve(/*turbopackIgnore: true*/ process.cwd(), configured === undefined || configured.trim() === "" ? ".pipeline-runs" : configured);
}

