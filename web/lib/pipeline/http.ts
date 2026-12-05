import { promises as fs } from "node:fs";
import path from "node:path";
import type { Complete, CustomHttp, ModelChoice, ModelConnection } from "./types";
import { completeOpenAI, createComplete, discoverModels, executeCustomHttp } from "./provider";
import { checkAbort, LIMITS, PipelineError, safeError } from "./limits";
import { createWorkspaceTools } from "./tools";
import { runPipeline } from "./runner";
import { reachableNodes } from "./reach";
import { validateCompletion, validateRequest } from "./validation";
import type { AgentTools } from "./types";
import { RunManager, runsDirectory, validateRunId, validateRunStart } from "./jobs";
import { withDefaultDuration, withRunBudget } from "./budget";
import { webResearchFromEnv } from "./research";
import type { WebResearchConfig } from "./research";

/**
 * The agent workspace: the single folder the agent tools may read and write. Controlled by
 * PIPELINE_WORKSPACE; it defaults to ".pipeline-workspace" beside the server's start directory
 * and is created on demand. Creation failure leaves agent tools unavailable (runs without agent
 * blocks still work); an Agent block that runs without them stops with an explicit error.
 */
async function workspaceTools(): Promise<AgentTools | undefined> {
  const configured = process.env.PIPELINE_WORKSPACE;
  const root = path.resolve(/*turbopackIgnore: true*/ process.cwd(), configured === undefined || configured.trim() === "" ? ".pipeline-workspace" : configured);
  try {
    await fs.mkdir(root, { recursive: true });
    return await createWorkspaceTools({ root });
  } catch {
    return undefined;
  }
}

/**
 * The run's search provider: the workspace setting sent with the request, else the server default
 * from WHITTLE_SEARCH_PROVIDER / WHITTLE_SEARXNG_URL / WHITTLE_BRAVE_KEY (keys only from the environment).
 */
export function withDefaultWebResearch<T extends { webResearch?: WebResearchConfig }>(request: T): T {
  // An explicit "off" from the browser wins over the server default and reaches the runner as no provider.
  if ((request.webResearch as { provider?: string } | undefined)?.provider === "none") {
    const { webResearch: _off, ...rest } = request;
    void _off;
    return rest as T;
  }
  if (request.webResearch) return request;
  const fallback = webResearchFromEnv(process.env);
  return fallback ? { ...request, webResearch: fallback } : request;
}

const RUN_MANAGER_KEY = Symbol.for("whittle.runManager");

/** One run manager per server process; kept on globalThis so dev-mode module reloads don't orphan live runs. */
export function runManager(): RunManager {
  const holder = globalThis as unknown as Record<symbol, RunManager | undefined>;
  holder[RUN_MANAGER_KEY] ??= new RunManager({
    dir: runsDirectory(),
    complete: (timeoutMs) => timeoutMs === undefined ? completeOpenAI : createComplete({ timeoutMs }),
    customHttp: executeCustomHttp,
    agentTools: workspaceTools,
  });
  return holder[RUN_MANAGER_KEY]!;
}

const LIBRARY_MODES = new Set(["library-save", "library-list", "library-get"]);

/**
 * The server's pipeline library: the folder the network MCP endpoint reads, so agents can find pipelines that
 * were published from the web app. Loaded lazily because it pulls in the MCP handlers.
 */
async function handleLibraryRequest(body: Record<string, unknown>, authority: string): Promise<{ status: number; data: unknown }> {
  // The library feeds agents that run with server keys. Without an access token, only this machine may change it.
  if (!process.env.WHITTLE_ACCESS_TOKEN?.trim() && !isLoopbackHost(hostname(authority))) {
    return { status: 403, data: { error: "Publishing to agents from another device needs server mode. Set WHITTLE_ACCESS_TOKEN on the server, or open Whittle at http://localhost." } };
  }
  const { agentHub } = await import("../server/hub");
  const { McpToolError } = await import("../../cli/mcp/handlers");
  try {
    const hub = await agentHub();
    if (body.mode === "library-list") {
      if (Object.keys(body).some((key) => key !== "mode")) throw new PipelineError("request");
      return { status: 200, data: await hub.handlers.listPipelines() };
    }
    if (body.mode === "library-get") {
      // Opens a library pipeline (for example one an agent built) in the editor; read-only, by file name.
      if (Object.keys(body).some((key) => !["mode", "name"].includes(key)) || typeof body.name !== "string") throw new PipelineError("request");
      const loaded = await hub.handlers.getPipeline({ name: body.name, format: "json" });
      return { status: 200, data: { file: loaded.file, content: loaded.content } };
    }
    if (Object.keys(body).some((key) => !["mode", "content", "overwrite"].includes(key))
      || typeof body.content !== "string" || (body.overwrite !== undefined && typeof body.overwrite !== "boolean")) throw new PipelineError("request");
    return { status: 200, data: await hub.handlers.savePipeline({ content: body.content, ...(body.overwrite ? { overwrite: true } : {}) }) };
  } catch (error) {
    // Library errors are written for people (file exists, invalid pipeline); anything else stays generic.
    if (error instanceof McpToolError) {
      const status = /already exists/.test(error.message) ? 409 : /folder is not available/.test(error.message) ? 503 : 400;
      return { status, data: { error: error.message } };
    }
    if (error instanceof PipelineError) return { status: error.status, data: { error: error.message } };
    return { status: 503, data: { error: "The server's pipeline library is not available." } };
  }
}

/** Handled by lib/server/schedules.ts (kept here so the schedule module loads only when needed). */
const SCHEDULE_MODES = new Set(["schedule-list", "schedule-save", "schedule-delete", "schedule-run-now"]);

const RUN_MODES = new Set(["run-start", "run-status", "run-list", "run-stop", "run-delete", "run-resume"]);

/** Background-run API: start, resume, poll, list, stop and delete runs that outlive the request. */
export async function handleRunRequest(body: Record<string, unknown>, manager: RunManager): Promise<unknown> {
  await manager.load();
  const only = (keys: string[]) => {
    if (Object.keys(body).some((key) => !keys.includes(key))) throw new PipelineError("request");
  };
  switch (body.mode) {
    case "run-start":
      return { run: await manager.start(withDefaultDuration(withDefaultWebResearch(validateRunStart(body)))) };
    case "run-resume": {
      // The same body as run-start (keys included: they were never stored), plus the run to continue.
      const runId = validateRunId(body.runId);
      return { run: await manager.resume(runId, withDefaultDuration(withDefaultWebResearch(validateRunStart(body)))) };
    }
    case "run-status": {
      only(["mode", "runId", "after"]);
      const after = body.after === undefined ? 0 : body.after;
      if (!Number.isSafeInteger(after) || (after as number) < 0) throw new PipelineError("request");
      const found = manager.get(validateRunId(body.runId), after as number);
      if (!found) throw new PipelineError("runMissing");
      return { run: found.run, events: found.events };
    }
    case "run-list":
      only(["mode"]);
      return { runs: manager.list(), running: manager.running() };
    case "run-stop":
      only(["mode", "runId"]);
      return { stopped: manager.stop(validateRunId(body.runId)) };
    case "run-delete":
      only(["mode", "runId"]);
      if (!(await manager.remove(validateRunId(body.runId)))) throw new PipelineError("runMissing");
      return { deleted: true };
    default:
      throw new PipelineError("request");
  }
}

function hostname(authority: string): string {
  try { return new URL(`http://${authority}`).hostname.replace(/^\[|\]$/g, "").toLowerCase(); } catch { return ""; }
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/**
 * Local-mode guard (no access token). Local mode has no sign-in, and its API can start runs, schedules and library
 * writes with the server's own keys, so it is meant for this machine only: `npm run dev` and `npm start` bind to
 * 127.0.0.1, and only loopback names and hostnames the operator lists in WHITTLE_ALLOWED_HOSTS (or the dev origin
 * list) are accepted. This also stops DNS rebinding, where a page on an attacker's domain makes its name resolve to
 * this machine so that Origin and Host match. Other devices should use server mode (WHITTLE_ACCESS_TOKEN), where the
 * session cookie (SameSite=Strict) or the Bearer token blocks both.
 */
export function hostAllowed(authority: string, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  if (env.WHITTLE_ACCESS_TOKEN?.trim()) return true;
  const host = hostname(authority);
  if (!host) return false;
  if (isLoopbackHost(host)) return true;
  const listed = [env.WHITTLE_ALLOWED_HOSTS, env.PIPELINE_ALLOWED_DEV_ORIGINS].flatMap((value) => (value ?? "").split(","))
    .map((item) => hostname(item.trim())).filter(Boolean);
  return listed.includes(host);
}

export function validateSameOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  const url = new URL(request.url);
  // Next may canonicalize request.url to localhost. Host retains the browser's authority.
  const authority = request.headers.get("host") ?? url.host;
  let originMatches = false;
  try {
    const parsed = new URL(origin ?? "");
    originMatches = parsed.origin === origin && parsed.host === authority && parsed.protocol === url.protocol;
  } catch { /* Missing or malformed Origin is rejected below. */ }
  if (request.method !== "POST" || !originMatches || (site !== null && site !== "same-origin") || !hostAllowed(authority)) {
    throw new PipelineError("origin");
  }
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new PipelineError("media");
  }
}

async function readBody(request: Request): Promise<unknown> {
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > LIMITS.requestBytes)) {
    throw new PipelineError("request");
  }
  if (!request.body) throw new PipelineError("request");
  const reader = request.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  request.signal.addEventListener("abort", cancel, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      checkAbort(request.signal);
      const chunk = await reader.read();
      checkAbort(request.signal);
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > LIMITS.requestBytes) {
        cancel();
        throw new PipelineError("request");
      }
      chunks.push(chunk.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw new PipelineError("request"); }
  } finally {
    request.signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export async function handlePipelineRequest(
  request: Request,
  complete: Complete = completeOpenAI,
  discover: (connection: ModelConnection, signal: AbortSignal) => Promise<ModelChoice[]> = discoverModels,
  customHttp: CustomHttp = executeCustomHttp,
  runs: () => RunManager = runManager,
): Promise<Response> {
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  try {
    validateSameOrigin(request);
    checkAbort(request.signal);
    const raw = await readBody(request);
    // Scheduled runs live in this server process; the first API request starts the scheduler (see schedules.ts).
    void import("../server/schedules").then(({ ensureScheduler }) => ensureScheduler()).catch(() => {});
    if (raw && typeof raw === "object" && !Array.isArray(raw) && SCHEDULE_MODES.has((raw as { mode?: unknown }).mode as string)) {
      const { handleScheduleRequest } = await import("../server/schedules");
      const result = await handleScheduleRequest(raw as Record<string, unknown>);
      return Response.json(result.data, { status: result.status, headers });
    }
    if (raw && typeof raw === "object" && !Array.isArray(raw) && LIBRARY_MODES.has((raw as { mode?: unknown }).mode as string)) {
      const result = await handleLibraryRequest(raw as Record<string, unknown>, request.headers.get("host") ?? new URL(request.url).host);
      return Response.json(result.data, { status: result.status, headers });
    }
    if (raw && typeof raw === "object" && !Array.isArray(raw) && RUN_MODES.has((raw as { mode?: unknown }).mode as string)) {
      return Response.json(await handleRunRequest(raw as Record<string, unknown>, runs()), { headers });
    }
    const body = validateRequest(raw);
    // A client-requested timeout override gets a dedicated adapter; injected test adapters pass through untouched.
    const requestComplete: Complete = body.mode !== "models" && body.timeoutMs !== undefined ? createComplete({ timeoutMs: body.timeoutMs }) : complete;
    if (body.mode === "models") {
      const models = await discover(body.connection, request.signal);
      checkAbort(request.signal);
      return Response.json({ models }, { headers });
    }
    if (body.mode === "chat") {
      const result = await requestComplete(body.model, body.messages, body.maxOutputTokens, request.signal);
      checkAbort(request.signal);
      return Response.json(validateCompletion(result), { headers });
    }
    if (reachableNodes(body.graph).some((node) => node.type === "delegated")) throw new PipelineError("legacyTeam");
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.signal.addEventListener("abort", abort, { once: true });
    if (request.signal.aborted) abort();
    const agentTools = await workspaceTools();
    // Settings caps apply to streamed runs as well as background runs.
    const budget = withRunBudget(requestComplete, withDefaultDuration(body).budget ?? {}, controller.signal);
    const iterator = runPipeline({ ...withDefaultWebResearch(body), complete: budget.complete, customHttp, ...(agentTools ? { agentTools } : {}), signal: budget.signal });
    const encoder = new TextEncoder();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      async pull(output) {
        try {
          const event = await iterator.next();
          if (cancelled) return;
          if (event.done) {
            request.signal.removeEventListener("abort", abort);
            budget.dispose();
            output.close();
          } else {
            const stopped = budget.stopReason();
            const value = event.value.type === "error" && stopped ? { ...event.value, error: stopped.message } : event.value;
            output.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
          }
        } catch (error) {
          if (!cancelled) {
            output.enqueue(encoder.encode(`${JSON.stringify({ type: "error", error: safeError(error).message })}\n`));
            output.close();
          }
          request.signal.removeEventListener("abort", abort);
          budget.dispose();
        }
      },
      async cancel() {
        cancelled = true;
        abort();
        budget.dispose();
        request.signal.removeEventListener("abort", abort);
        await iterator.return(undefined);
      },
    });
    return new Response(stream, {
      headers: { ...headers, "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no" },
    });
  } catch (error) {
    const safe = safeError(request.signal.aborted ? new PipelineError("cancelled") : error);
    return Response.json({ error: safe.message }, { status: safe.status, headers });
  }
}
