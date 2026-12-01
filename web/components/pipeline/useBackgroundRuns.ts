"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { LIMITS } from "@/lib/pipeline";
import type { CustomBlockDefinition, PipelineEvent, PipelineGraph, TokenUsage } from "@/lib/pipeline";
import type { PipelineNodeStatus } from "./PipelineCanvas";
import { saveArtifact } from "./artifact-state";
import { BackgroundRunError, followBackgroundRun, getBackgroundRun, notifyRunFinished, resumeBackgroundRun, runBudgetFromSettings, startBackgroundRun, stopBackgroundRun } from "./background-run";
import type { RunSummary as BackgroundRunSummary } from "./background-run";
import { extractHtmlDocument } from "./html-preview";
import { backgroundRunBody, resumeRunBody, webResearchField } from "./run-request";
import { wallClock, WORKER_INPUT_HISTORY } from "./studio-helpers";
import type { WorkerInput } from "./studio-helpers";
import { newChatMessage } from "./studio-state";
import type { ChatMessage, Conversation, PendingRun, SavedPipeline, StudioState } from "./studio-state";
import type { useRunStats } from "./useRunStats";

type StudioTab = "pipeline" | "chat" | "runs" | "settings";

type BackgroundRunOptions = {
  state: StudioState;
  stateRef: RefObject<StudioState>;
  setState: Dispatch<SetStateAction<StudioState>>;
  ready: boolean;
  busy: boolean;
  runMetrics: ReturnType<typeof useRunStats>;
  /** The in-flight chat request; set while a reply is being produced or followed. */
  requestRef: RefObject<AbortController | null>;
  /** The background run this page is following, so Stop can stop it on the server. */
  backgroundRunRef: RefObject<string | null>;
  userStoppedRef: RefObject<boolean>;
  updateConversation: (patch: Partial<Conversation>, id?: string) => void;
  setBusy: Dispatch<SetStateAction<"chat" | null>>;
  setStatus: (status: string) => void;
  setError: (error: string) => void;
  setTab: Dispatch<SetStateAction<StudioTab>>;
  setActiveNodeId: Dispatch<SetStateAction<string | undefined>>;
  setNodeStatuses: Dispatch<SetStateAction<Record<string, PipelineNodeStatus>>>;
  setOutputs: Dispatch<SetStateAction<Record<string, string>>>;
  setWorkerInputs: Dispatch<SetStateAction<Record<string, WorkerInput[]>>>;
  setWorkerInputPipelineId: Dispatch<SetStateAction<string | null>>;
  setArtifactPanelOpen: Dispatch<SetStateAction<boolean>>;
};

/**
 * Pipeline run execution for chat: streaming runs, background runs (start, follow, resume after a
 * server restart, stop), reconnecting to pending runs after a reload, and delivering replies.
 */
export function useBackgroundRuns({ state, stateRef, setState, ready, busy, runMetrics, requestRef, backgroundRunRef, userStoppedRef, updateConversation,
  setBusy, setStatus, setError, setTab, setActiveNodeId, setNodeStatuses, setOutputs, setWorkerInputs, setWorkerInputPipelineId, setArtifactPanelOpen }: BackgroundRunOptions) {
  // The background run whose start request has not answered yet. Stop waits for it: the server does not know the run
  // until then, and runPipelineInBackground stops it as soon as the start returns.
  const startingRunRef = useRef<string | null>(null);

  function settleRunningNodes(status: "failed" | "stopped") {
    runMetrics.finish(status);
    setNodeStatuses((previous) => {
      const next = { ...previous };
      for (const [id, current] of Object.entries(next)) if (current === "running") next[id] = status;
      return next;
    });
  }

  function stop() {
    userStoppedRef.current = true;
    const runId = backgroundRunRef.current;
    if (runId) {
      // Keep following: the server reports the run as stopped, or delivers it if it had already finished.
      setStatus("Stopping the background run...");
      if (startingRunRef.current === runId) return;
      void stopBackgroundRun(runId).catch(() => setError("The background run could not be stopped. It may still be running on the server; try Stop again or use the Runs tab."));
      return;
    }
    requestRef.current?.abort();
    settleRunningNodes("stopped");
    setStatus("Stopped. No further pipeline steps will run.");
  }

  /** Applies one run event to the canvas, monitor and metrics. Returns the result on "complete"; throws on "error". */
  function applyPipelineEvent(event: PipelineEvent, graph: PipelineGraph, aborted: boolean): { text: string; usage?: TokenUsage } | undefined {
    runMetrics.record(event);
    if (event.type === "worker-input" && event.nodeId && typeof event.assignment === "string" && Array.isArray(event.messages)) {
      const nodeId = event.nodeId;
      const entry: WorkerInput = { branchId: event.branchId, assignment: event.assignment, messages: event.messages };
      setWorkerInputs((previous) => ({ ...previous, [nodeId]: [...(previous[nodeId] ?? []), entry].slice(-WORKER_INPUT_HISTORY) }));
    }
    if (event.type === "error") {
      if (event.nodeId) setNodeStatuses((previous) => ({ ...previous, [event.nodeId!]: aborted ? "stopped" : "failed" }));
      throw new Error(event.error || "Pipeline failed.");
    }
    if (event.type === "node-start") {
      setActiveNodeId(event.nodeId);
      if (event.nodeId) setNodeStatuses((previous) => ({ ...previous, [event.nodeId!]: "running" }));
      const node = graph.nodes.find((item) => item.id === event.nodeId);
      setStatus(node?.type === "delegated" ? `Planning and running workers: ${node.label}...` : `Running ${node?.label ?? "pipeline block"}...`);
    }
    if (event.type === "node-iteration") {
      const node = event.nodeId ? graph.nodes.find((item) => item.id === event.nodeId) : undefined;
      setStatus(`${node?.label ?? "Agent block"} · model call ${event.iteration ?? ""} ${event.tool ? `· ran tool ${event.tool}` : "· choosing next action"}...`.replace(/\s+/g, " "));
    }
    if (event.type === "node-complete" && event.nodeId) {
      setNodeStatuses((previous) => ({ ...previous, [event.nodeId!]: "complete" }));
      setOutputs((previous) => {
        const output = event.output ?? "";
        if (!event.branchId) return { ...previous, [event.nodeId!]: output };
        const branchOutput = `Branch ${event.branchId}:\n${output}`;
        return { ...previous, [event.nodeId!]: previous[event.nodeId!] ? `${previous[event.nodeId!]}\n\n${branchOutput}` : branchOutput };
      });
    }
    if (event.type === "complete") return { text: event.output ?? "", usage: event.usage };
    return undefined;
  }

  async function streamPipelineEvents(graph: PipelineGraph, customBlocks: CustomBlockDefinition[], input: string, maxOutputTokens: number, controller: AbortController): Promise<{ text: string; usage?: TokenUsage }> {
    const response = await fetch("/api/pipeline", {
      method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
      body: JSON.stringify({ mode: "pipeline", graph, models: state.models, customBlocks, input, maxOutputTokens, maxCheckRetries: state.maxCheckRetries, timeoutMs: state.providerTimeoutMs, budget: runBudgetFromSettings(state.runSettings), ...webResearchField(state) }),
    });
    if (!response.ok) throw new Error((await response.json()).error || `Request failed (${response.status}).`);
    if (!response.body) throw new Error("The pipeline did not return a result stream.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let result: { text: string; usage?: TokenUsage } | undefined;
    const consume = (line: string) => {
      if (!line.trim()) return;
      result = applyPipelineEvent(JSON.parse(line) as PipelineEvent, graph, controller.signal.aborted) ?? result;
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        let split: number;
        while ((split = buffer.indexOf("\n")) !== -1) { consume(buffer.slice(0, split)); buffer = buffer.slice(split + 1); }
        if (done) { consume(buffer); break; }
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    if (!result) throw new Error("Connection closed before the pipeline finished.");
    return result;
  }

  /**
   * Continues a run the server marked interrupted after a restart, by resending the request built
   * exactly as it was started (keys are never stored on the server). Returns when the run is
   * running again; throws a message suggesting a retry when it cannot continue.
   */
  async function resumeInterruptedRun(run: BackgroundRunSummary, conversationId: string, signal: AbortSignal): Promise<void> {
    const current = stateRef.current;
    const conversation = current.conversations.find((c) => c.id === conversationId);
    const body = conversation && run.maxOutputTokens !== undefined ? resumeRunBody(current, conversation, run.id, run.pipelineId, run.maxOutputTokens) : undefined;
    if (!body) throw new Error("The server restarted during this background run. It could continue from its last completed block, but its conversation or pipeline is no longer in this browser. Retry the last message to run it again.");
    setStatus(`The server restarted during "${run.pipelineName}". Resuming from the last completed block…`);
    try {
      await resumeBackgroundRun(body, signal);
    } catch (error) {
      if (!(error instanceof BackgroundRunError) || error.status >= 500 || error.status === 429) throw error;
      // Another tab may have resumed it first: then just keep following.
      const latest = await getBackgroundRun(run.id, Number.MAX_SAFE_INTEGER, signal).catch(() => undefined);
      if (latest?.run.status === "running") return;
      throw new Error(`The server restarted during this background run and it could not be resumed. ${error.message} Retry the last message to run it again.`);
    }
  }

  /** Follows a background run to its result, resuming it after a server restart; aborting the controller only stops following. */
  async function followRunToResult(runId: string, graph: PipelineGraph, controller: AbortController, conversationId: string): Promise<{ text: string; usage?: TokenUsage }> {
    let result: { text: string; usage?: TokenUsage } | undefined;
    let after = 0;
    for (let resumes = 0; ; resumes++) {
      const final = await followBackgroundRun(runId, (event) => {
        after = Math.max(after, event.seq);
        result = applyPipelineEvent(event, graph, controller.signal.aborted || userStoppedRef.current) ?? result;
      }, { signal: controller.signal, after });
      // The run record holds the complete output even when saved history clipped intermediate events.
      if (final.status === "completed") return final.output !== undefined ? { text: final.output, usage: final.usage ?? result?.usage } : result ?? { text: "" };
      if (final.status === "interrupted" && final.resumable && !userStoppedRef.current && resumes < 5) {
        await resumeInterruptedRun(final, conversationId, controller.signal);
        continue;
      }
      if (final.status === "interrupted") throw new Error(`${final.error || "The server stopped while this run was in progress."} Retry the last message to run it again.`);
      throw new Error(final.error || "The background run did not finish.");
    }
  }

  async function runPipelineInBackground(graph: PipelineGraph, customBlocks: CustomBlockDefinition[], input: string, maxOutputTokens: number,
    controller: AbortController, conversationId: string, pipeline: SavedPipeline): Promise<{ text: string; usage?: TokenUsage }> {
    // The ID is chosen here and recorded on the conversation before the request, so a reload or Stop while the
    // start request is in flight can still find (and stop or collect) the run.
    const runId = crypto.randomUUID();
    backgroundRunRef.current = runId;
    const pendingRun: PendingRun = { runId, startedAt: wallClock(), pipelineName: pipeline.name.slice(0, 128) };
    updateConversation({ pendingRun }, conversationId);
    startingRunRef.current = runId;
    try {
      await startBackgroundRun(backgroundRunBody(state, { graph, customBlocks, input, maxOutputTokens }, { runId, pipeline, conversationId }));
    } catch (error) {
      // A refusal from the server (an HTTP error) means no run exists. A lost connection is ambiguous: the server may
      // have accepted the run before the reply was lost, so look for it before giving up on the reply.
      if (error instanceof BackgroundRunError && error.status > 0) throw error;
      try { await getBackgroundRun(runId, 0, controller.signal); }
      catch { throw error; }
    } finally {
      if (startingRunRef.current === runId) startingRunRef.current = null;
    }
    if (userStoppedRef.current) void stopBackgroundRun(runId).catch(() => {});
    else setStatus(`Running "${pipeline.name}" in the background. You can close this tab; the reply will be here when you come back.`);
    return followRunToResult(runId, graph, controller, conversationId);
  }

  /** Appends a reply, captures an HTML artifact and reports status. Shared by live and reconnected runs. */
  function deliverReply(conversationId: string, messages: ChatMessage[], text: string, name: string, usage: TokenUsage | undefined, title: string) {
    const reply = newChatMessage("assistant", text, name, usage);
    setState((prev) => ({ ...prev, conversations: prev.conversations.map((c) => c.id === conversationId ? { ...c, messages: [...messages, reply] } : c) }));
    // A reply carrying a full HTML document becomes a versioned artifact for this conversation.
    const artifactHtml = extractHtmlDocument(text);
    if (artifactHtml && artifactHtml.length <= LIMITS.textChars) {
      setState((prev) => ({ ...prev, artifacts: saveArtifact(prev.artifacts, { conversationId, kind: "html", text: artifactHtml, title: title || "Untitled artifact" }).artifacts }));
      setArtifactPanelOpen(true);
    }
    setStatus(artifactHtml && artifactHtml.length > LIMITS.textChars ? "Response received, but the HTML artifact exceeds the size limit and was not saved." : "Response received.");
  }

  /** After a reload, picks up the newest background run whose reply has not arrived and follows it to the end. */
  // A run is resumed from history by marking its conversation pending and asking the effect below
  // to collect that conversation first; collecting resumes an interrupted run on its own.
  const historyResumeRef = useRef<{ conversationId: string; status: string } | null>(null);
  const [historyResumeTick, setHistoryResumeTick] = useState(0);

  /** Resumes an interrupted run from the Runs tab: it is collected into its conversation like a reconnected run. */
  function resumeFromHistory(run: BackgroundRunSummary) {
    const target = run.conversationId ? state.conversations.find((c) => c.id === run.conversationId) : undefined;
    if (!target) return;
    if (requestRef.current || busy) { setError("Wait for the current reply to finish, or stop it, before resuming another run."); return; }
    const pendingRun: PendingRun = { runId: run.id, startedAt: run.createdAt, pipelineName: run.pipelineName.slice(0, 128) };
    updateConversation({ pendingRun }, target.id);
    setState((previous) => ({ ...previous, activeConversationId: target.id }));
    setTab("chat");
    historyResumeRef.current = { conversationId: target.id, status: `Resuming the interrupted run of "${run.pipelineName}" from its last completed block…` };
    setHistoryResumeTick((tick) => tick + 1);
  }

  /**
   * After a reload, picks up the newest background run whose reply has not arrived and follows it
   * to the end, resuming it if a server restart interrupted it.
   */
  const resumePendingRun = useEffectEvent(async () => {
    if (requestRef.current) return;
    const current = stateRef.current;
    const preferred = historyResumeRef.current;
    historyResumeRef.current = null;
    const pending = current.conversations.find((c) => c.id === preferred?.conversationId && c.pendingRun)
      ?? current.conversations.filter((c) => c.pendingRun).sort((a, b) => b.pendingRun!.startedAt - a.pendingRun!.startedAt)[0];
    if (!pending?.pendingRun) return;
    const pendingRun = pending.pendingRun;
    const status = preferred?.conversationId === pending.id ? preferred.status : undefined;
    const { runId, pipelineName } = pendingRun;
    const conversationId = pending.id;
    const pipeline = current.pipelines.find((item) => item.id === pending.pipelineId);
    const graph: PipelineGraph = pipeline?.graph ?? { nodes: [], edges: [] };
    const controller = new AbortController(); requestRef.current = controller;
    backgroundRunRef.current = runId; userStoppedRef.current = false;
    let keepPending = false;
    setBusy("chat"); setError("");
    setStatus(status ?? `Reconnected to the background run of "${pipelineName}". It kept running while this page was closed.`);
    setActiveNodeId(undefined); setNodeStatuses({}); setOutputs({}); setWorkerInputs({}); setWorkerInputPipelineId(pipeline?.id ?? null);
    if (pipeline) runMetrics.begin(pipeline, current.customBlocks);
    try {
      const result = await followRunToResult(runId, graph, controller, conversationId);
      const messages = stateRef.current.conversations.find((c) => c.id === conversationId)?.messages ?? [];
      deliverReply(conversationId, messages, result.text, pipelineName, result.usage, pending.title);
      if (stateRef.current.runSettings.notifyBrowser) notifyRunFinished(`Whittle: "${pipelineName}" finished`, result.text);
    } catch (e) {
      if (controller.signal.aborted && !userStoppedRef.current) keepPending = true;
      else if (userStoppedRef.current) { settleRunningNodes("stopped"); setStatus("Background run stopped. You can retry the last message."); }
      else if (e instanceof BackgroundRunError && e.status === 404) {
        setError(wallClock() - pendingRun.startedAt < 120_000
          ? "This conversation's background run never reached the server (the page closed while it was starting). Retry the last message to run it."
          : "This conversation's background run is no longer on the server (it was deleted, pruned, or the run history folder was cleared). Retry the last message to run it again.");
        setStatus("Background run not found.");
      } else { settleRunningNodes("failed"); setError(e instanceof Error ? e.message : "The background run failed."); setStatus("Background run failed."); }
    } finally {
      if (!keepPending) updateConversation({ pendingRun: undefined }, conversationId);
      backgroundRunRef.current = null; userStoppedRef.current = false;
      requestRef.current = null; setBusy(null); setActiveNodeId(undefined);
      // Other conversations may also be waiting on background runs (for example from another tab): collect them next.
      if (!keepPending) setTimeout(() => { void resumePendingRun(); }, 500);
    }
  });

  useEffect(() => { if (ready) void resumePendingRun(); }, [ready, historyResumeTick]);

  return { settleRunningNodes, stop, streamPipelineEvents, runPipelineInBackground, deliverReply, resumeFromHistory };
}
