// Regression tests for the second full review (Nov 30): server, engine, browser app and CLI findings.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PipelineError, safeError } from "../lib/pipeline/limits";
import type { RunStatus } from "../lib/pipeline/jobs";
import { handleScheduleRequest, ScheduleError, Scheduler, validateScheduleInput } from "../lib/server/schedules";
import type { Schedule } from "../lib/server/schedules";
import { formatChecks, parseEnvFile, runDoctor } from "../cli/doctor";
import { parseArgs } from "../cli/args";
import { costLimitSupported, McpToolError } from "../cli/mcp/handlers";
import type { ParsedPipelineFile } from "../cli/engine";
import { SetupError } from "../cli/engine";
import { PipelineFileError } from "../components/pipeline/pipeline-file";
import { runPipeline } from "../lib/pipeline/runner";
import { backEdges } from "../lib/pipeline/reach";
import { nodeTools } from "../lib/pipeline/research";
import { parseCustomEndpoint } from "../lib/pipeline/endpoint";
import { runAgentLoop } from "../lib/pipeline/agent";
import { LIMITS } from "../lib/pipeline/limits";
import { withDefaultWebResearch } from "../lib/pipeline/http";
import { defaultRunDurationMs, DEFAULT_RUN_MAX_DURATION_MS, withDefaultDuration } from "../lib/pipeline/budget";
import { validateWebResearch } from "../lib/pipeline/validation";
import { webResearchRequest } from "../components/pipeline/web-research-settings";
import { splitMathText } from "../components/pipeline/math-split";
import { zipUncompressedSize } from "../components/pipeline/zip-size";
import { Document, Packer, Paragraph } from "docx";
import { createPipelineFile, createPipelineMarkdown, importPipelineFile } from "../components/pipeline/pipeline-file";
import { applyWorkspaceBackup, createWorkspaceBackup, readWorkspaceBackup } from "../components/pipeline/workspace-backup";
import { initialState } from "../components/pipeline/studio-state";
import type { Complete, PipelineEdge, PipelineEvent, PipelineGraph, PipelineNode, StudioModel } from "../lib/pipeline/types";

type Test = (name: string, run: () => void | Promise<void>) => void;

const HOUR = 3_600_000;
const base = {
  name: "Morning brief", pipeline: "chain.whittle.json", spec: { kind: "daily", time: "07:00" }, timeZone: "UTC",
  budget: { maxModelCalls: 10, maxDurationMs: 60_000 },
};

/** Loads a second, independent copy of a compiled module, as Turbopack's instrumentation layer does. */
function secondCopy<T>(request: string): T {
  const id = require.resolve(request);
  const cached = require.cache[id];
  delete require.cache[id];
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- the test needs a fresh CommonJS copy
  try { return require(id) as T; } finally { if (cached) require.cache[id] = cached; else delete require.cache[id]; }
}

export function registerReviewTwoTests(test: Test) {
  test("review 2: errors from a second copy of a module still match instanceof", () => {
    const limits = secondCopy<typeof import("../lib/pipeline/limits")>("../lib/pipeline/limits");
    assert.notEqual(limits.PipelineError, PipelineError, "really a second copy");
    const foreign = new limits.PipelineError("runMissing");
    assert.ok(foreign instanceof PipelineError);
    assert.equal(safeError(foreign).status, 404, "kept as a 404 instead of becoming a provider error");
    assert.ok(!(new Error("plain") instanceof PipelineError));
    assert.ok(!((null as unknown as object) instanceof PipelineError));
    const schedules = secondCopy<typeof import("../lib/server/schedules")>("../lib/server/schedules");
    assert.ok(new schedules.ScheduleError("x") instanceof ScheduleError);
    const handlers = secondCopy<typeof import("../cli/mcp/handlers")>("../cli/mcp/handlers");
    assert.ok(new handlers.McpToolError("x") instanceof McpToolError);
    assert.ok(!(new SetupError("x") instanceof McpToolError), "brands are distinct");
    const engine = secondCopy<typeof import("../cli/engine")>("../cli/engine");
    assert.ok(new engine.SetupError("x") instanceof SetupError);
    const file = secondCopy<typeof import("../components/pipeline/pipeline-file")>("../components/pipeline/pipeline-file");
    assert.ok(new file.PipelineFileError("x") instanceof PipelineFileError);
  });

  test("review 2: a schedule error from another module copy is still a 400", async () => {
    const schedules = secondCopy<typeof import("../lib/server/schedules")>("../lib/server/schedules");
    const target = { save: async () => { throw new schedules.ScheduleError("Unknown schedule."); } } as unknown as Scheduler;
    const result = await handleScheduleRequest({ mode: "schedule-save", schedule: { ...base, id: "11111111-1111-4111-8111-111111111111" } }, target);
    assert.deepEqual(result, { status: 400, data: { error: "Unknown schedule." } });
  });

  test("review 2: a schedules file that cannot be written never re-fires runs and keeps the timer armed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whittle-review2-"));
    const file = path.join(dir, "schedules.json");
    let now = Date.UTC(2026, 0, 5, 7, 10);
    writeFileSync(file, JSON.stringify({ version: 1, schedules: [{
      ...base, id: "11111111-1111-4111-8111-111111111111", enabled: true, createdAt: now - 48 * HOUR, updatedAt: now - 48 * HOUR,
      nextRunAt: Date.UTC(2026, 0, 5, 7, 0),
    }] }));
    // A directory where the temporary file goes makes every write fail (permissions do not stop root).
    mkdirSync(`${file}.${process.pid}.tmp`);
    const timers: number[] = [];
    const started: Schedule[] = [];
    const status = new Map<string, RunStatus>();
    const scheduler = new Scheduler({
      file, now: () => now, setTimer: (_fn, ms) => { timers.push(ms); return timers.length; }, clearTimer: () => {},
      runStatus: (id) => status.get(id),
      startRun: async (schedule) => { started.push(schedule); const id = `run-${started.length}`; status.set(id, "completed"); return id; },
    });
    const errors = console.error;
    console.error = () => {};
    try {
      await scheduler.start();
      assert.equal(started.length, 1, "the missed firing ran once");
      assert.ok(timers.length >= 1, "timer armed despite the failed write");
      // Every API request calls start() again; it must not re-read the stale file and fire again.
      await scheduler.start();
      await scheduler.list();
      assert.equal(started.length, 1);
      const listed = await handleScheduleRequest({ mode: "schedule-list" }, scheduler);
      assert.match((listed.data as { warning?: string }).warning ?? "", /cannot be written/);
      // The timer keeps going after a failed write.
      now = Date.UTC(2026, 0, 6, 7, 0);
      const armed = timers.length;
      await scheduler.tick();
      assert.equal(started.length, 2);
      assert.ok(timers.length > armed, "re-armed after the failed write");
      // A user's change that cannot be saved is refused and rolled back.
      const saved = await handleScheduleRequest({ mode: "schedule-save", schedule: { ...base, name: "Second" } }, scheduler);
      assert.equal(saved.status, 400);
      assert.match((saved.data as { error: string }).error, /could not be saved/);
      assert.equal((await scheduler.list()).length, 1);
      const removed = await handleScheduleRequest({ mode: "schedule-delete", id: "11111111-1111-4111-8111-111111111111" }, scheduler);
      assert.equal(removed.status, 400);
      assert.equal((await scheduler.list()).length, 1);
    } finally {
      console.error = errors;
      scheduler.stop();
    }
  });

  test("review 2: stored schedules need valid unique ids and a well-formed last outcome", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "whittle-review2-"));
    const file = path.join(dir, "schedules.json");
    const now = Date.UTC(2026, 0, 5, 6, 0);
    const entry = (id: unknown, extra: Record<string, unknown> = {}) => ({ ...base, id, enabled: true, createdAt: now, updatedAt: now, ...extra });
    writeFileSync(file, JSON.stringify({ version: 1, schedules: [
      entry(undefined), entry("not-an-id"),
      entry("11111111-1111-4111-8111-111111111111", { last: { at: now, outcome: "started", runId: "run-1" } }),
      entry("11111111-1111-4111-8111-111111111111", { name: "Duplicate" }),
      entry("22222222-2222-4222-8222-222222222222", { last: { at: "yesterday", outcome: "maybe", html: "<b>" } }),
    ] }));
    const scheduler = new Scheduler({ file, now: () => now, setTimer: () => 1, clearTimer: () => {}, runStatus: () => undefined, startRun: async () => "x" });
    const views = await scheduler.list();
    assert.deepEqual(views.map((view) => view.id), ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"]);
    assert.equal(views[0].name, "Morning brief");
    assert.deepEqual(views[0].last, { at: now, outcome: "started", runId: "run-1" });
    assert.equal(views[1].last, undefined);
    scheduler.stop();
    assert.ok(validateScheduleInput(base, "UTC"));
  });

  test("review 2: a join uses only the latest output of a source that a retry loop re-ran", async () => {
    const node = (id: string, type: PipelineNode["type"], extra: Partial<PipelineNode> = {}): PipelineNode => ({ id, type, x: 0, y: 0, label: id, ...extra });
    const model: StudioModel = { id: "m", name: "M", model: "x", baseUrl: "https://api.example.com/v1", contextWindow: 100_000 };
    let calls = 0;
    const joinInputs: string[] = [];
    const complete: Complete = async (_model, messages) => {
      calls += 1;
      const system = messages.find((message) => message.role === "system")?.content ?? "";
      if (system === "J") joinInputs.push(messages.at(-1)!.content);
      return { text: `${system}#${calls}`, usage: { input: 1, output: 1 } };
    };
    // S feeds the join J and a Check whose fail edge re-runs A → S; B is J's other input.
    const graph: PipelineGraph = {
      nodes: [node("start", "start"), node("A", "model", { modelId: "m", prompt: "A" }), node("S", "model", { modelId: "m", prompt: "S" }),
        node("K", "check", { checkOperator: "contains", value: "#4", checkRetries: 3 }), node("B", "model", { modelId: "m", prompt: "B" }),
        node("J", "model", { modelId: "m", prompt: "J" }), node("out", "output"), node("out2", "output")],
      edges: ([["start", "A", "out"], ["start", "B", "out"], ["A", "S", "out"], ["S", "J", "out"], ["S", "K", "out"], ["K", "A", "fail"],
        ["K", "out2", "pass"], ["B", "J", "out"], ["J", "out", "out"]] as const).map(([from, to, port], index) => ({ id: `e${index}`, from, to, port })),
    };
    const events: PipelineEvent[] = [];
    for await (const event of runPipeline({ graph, models: [model], input: "in", maxOutputTokens: 16, complete, maxCheckRetries: 3 })) events.push(event);
    assert.equal(events.at(-1)!.type, "complete", JSON.stringify(events.at(-1)));
    assert.equal(joinInputs.length, 1);
    assert.match(joinInputs[0], /S#4/);
    assert.doesNotMatch(joinInputs[0], /S#2/, "the rejected first attempt is not merged");
  });

  test("review 2: loop edges do not depend on the order edges are stored in", () => {
    const node = (id: string, type: PipelineNode["type"]): PipelineNode => ({ id, type, x: 0, y: 0, label: id });
    const edge = (id: string, from: string, to: string, port: PipelineEdge["port"] = "out"): PipelineEdge => ({ id, from, to, port });
    const permutations = (edges: PipelineEdge[]) => [edges, [...edges].reverse(), [...edges.slice(1), edges[0]], [...edges].sort((a, b) => (a.to < b.to ? 1 : -1))];
    // A loop entered at two blocks (P feeds both M1 and M2, which join at J): the retry edge is the loop edge.
    const twoEntries: PipelineGraph = {
      nodes: ["start", "P", "M1", "M2", "J", "C", "out"].map((id) => node(id, id === "start" ? "start" : id === "C" ? "check" : id === "out" ? "output" : "model")),
      edges: [edge("e0", "start", "P"), edge("e1", "P", "M1"), edge("e2", "P", "M2"), edge("e3", "M1", "J"), edge("e4", "M2", "J"),
        edge("e5", "J", "C"), edge("e6", "C", "out", "pass"), edge("e7", "C", "M1", "fail")],
    };
    for (const edges of permutations(twoEntries.edges)) assert.deepEqual([...backEdges({ ...twoEntries, edges })], ["e7"]);
    // Check → Fix → back into Check: the edge returning into the Check is the loop edge, so the Check is no join.
    const fixLoop: PipelineGraph = {
      nodes: ["start", "W", "C", "F", "out"].map((id) => node(id, id === "start" ? "start" : id === "C" ? "check" : id === "out" ? "output" : "model")),
      edges: [edge("a", "start", "W"), edge("b", "W", "C"), edge("c", "C", "F", "fail"), edge("d", "F", "C"), edge("e", "C", "out", "pass")],
    };
    for (const edges of permutations(fixLoop.edges)) assert.deepEqual([...backEdges({ ...fixLoop, edges })], ["d"]);
  });

  test("review 2: blocks with file tools get web research only when they ask for it", () => {
    const model = (tools?: PipelineNode["tools"]): PipelineNode => ({ id: "m", type: "model", x: 0, y: 0, label: "m", modelId: "x", ...(tools ? { tools } : {}) });
    assert.deepEqual(nodeTools(model(), true), { web: true, files: false });
    assert.deepEqual(nodeTools(model({ files: true }), true), { web: false, files: true }, "files alone: no web");
    assert.deepEqual(nodeTools(model({ files: true, web: true }), true), { web: true, files: true });
    assert.deepEqual(nodeTools({ ...model(), type: "agent" }, true), { web: false, files: true }, "Agent blocks too");
    assert.deepEqual(nodeTools(model({ web: true }), false), { web: false, files: false }, "never without a provider");
  });

  test("review 2: credential-like query parameters are refused in saved block URLs", () => {
    for (const name of ["api_token", "auth_token", "x-api-key", "subscription-key", "private_token", "access_key", "apiKey", "sig", "client_secret", "password"]) {
      assert.throws(() => parseCustomEndpoint(`https://api.example.com/v1/items?${name}=abc`), PipelineError, name);
    }
    for (const name of ["q", "page", "limit", "format", "author", "config"]) {
      assert.ok(parseCustomEndpoint(`https://api.example.com/v1/items?${name}=abc`), name);
    }
  });

  test("review 2: the tool loop runs no tools without budget left, and caps tool calls per block", async () => {
    const model: StudioModel = { id: "m", name: "M", model: "x", baseUrl: "https://api.example.com/v1", contextWindow: 1_000_000 };
    const spec = { name: "read_file", description: "Read.", parameters: { type: "object", properties: {}, additionalProperties: false } };
    const drain = async (generator: AsyncGenerator<unknown, unknown>) => { for (;;) { const next = await generator.next(); if (next.done) return next.value; } };
    let executed = 0;
    const calls = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `c${index}`, name: "read_file", arguments: "{}" }));
    // maxSteps 1: the model asks for a tool, but no call is left for the answer, so the tool never runs.
    await assert.rejects(drain(runAgentLoop({
      nodeId: "a", branchId: "1", model, systemPrompt: "", input: "x", specs: [spec], maxSteps: 1, maxOutputTokens: 64,
      execute: async () => { executed += 1; return "ok"; },
      complete: async () => ({ text: "", toolCalls: calls(1) }), signal: new AbortController().signal,
    })), (error: unknown) => error instanceof PipelineError && error.code === "agent");
    assert.equal(executed, 0);
    // Past the per-block cap, further calls get an error result instead of running.
    let rounds = 0;
    const results: string[] = [];
    const output = await drain(runAgentLoop({
      nodeId: "a", branchId: "1", model, systemPrompt: "", input: "x", specs: [spec], maxSteps: LIMITS.agentMaxSteps, maxOutputTokens: 64,
      execute: async () => { executed += 1; return "ok"; },
      complete: async (_model, messages) => {
        for (const message of messages) if (message.role === "tool") results.push(message.content);
        rounds += 1;
        return rounds <= 10 ? { text: "", toolCalls: calls(16) } : { text: "done" };
      },
      signal: new AbortController().signal,
    })) as { output: string };
    assert.equal(output.output, "done");
    assert.equal(executed, LIMITS.agentToolCalls);
    assert.match(results.at(-1)!, /used its 128 tool calls/);
  });

  test("review 2: math splitting stays linear on long runs of backslashes and backticks", () => {
    const started = Date.now();
    splitMathText(`${"\\".repeat(200_000)} $x$`);
    let ticks = "";
    for (let length = 1500; length > 0; length -= 1) ticks += `${"`".repeat(length)} `;
    splitMathText(`${ticks}$y$`);
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
    assert.deepEqual(splitMathText("a \\$5 and $x$ and `$z$` and \\\\$w$").filter((piece) => piece.formula).map((piece) => piece.formula), ["x", "w"]);
  });

  test("review 2: a Markdown share with a code fence in the description still imports", () => {
    const state = initialState();
    const graph = state.graph;
    const text = createPipelineFile({ name: "Fenced", input: "", graph, description: "Example:\n```\nprint(1)" }, state.models, state.customBlocks);
    const markdown = createPipelineMarkdown(text);
    assert.equal(importPipelineFile(markdown, initialState()).pipeline.description, "Example:\n```\nprint(1)");
  });

  test("review 2: backups check real keys only, and restored pipelines that send data need review", () => {
    const state = initialState();
    const chat = { ...state, conversations: [{ ...(state.conversations[0] ?? { id: "c1", title: "Chat", modelId: null, pipelineId: null, createdAt: 1, updatedAt: 1 }),
      messages: [{ id: "m1", role: "assistant" as const, content: "connect(api_key=os.environ['KEY']) and password: hunter2", createdAt: 1 }] }] };
    // Ordinary chat text that looks like a credential no longer blocks a backup; a configured key still does.
    assert.ok(createWorkspaceBackup(chat as typeof state, ["real-configured-key-123456"]));
    assert.throws(() => createWorkspaceBackup({ ...chat, pipelineName: "real-configured-key-123456" } as typeof state, ["real-configured-key-123456"]), /API keys appears/);
    const http = { id: "hook", name: "Hook", action: { kind: "http" as const, method: "POST" as const, url: "https://hooks.example.com/x" } };
    const sending = { id: "p-send", name: "Sender", input: "", saved: true, graph: { nodes: [{ id: "n", type: "custom" as const, x: 0, y: 0, label: "Hook", customBlockId: "hook" }], edges: [] } };
    const backedUp = { ...state, customBlocks: [http], pipelines: [...state.pipelines, sending] };
    const { state: restored, summary } = readWorkspaceBackup(createWorkspaceBackup(backedUp as typeof state, []));
    assert.equal(summary.needsReview, 1);
    const applied = applyWorkspaceBackup(initialState(), restored);
    assert.equal(applied.pipelines.find((pipeline) => pipeline.id === "p-send")?.saved, false);
    for (const pipeline of applied.pipelines.filter((item) => item.id !== "p-send")) {
      assert.equal(pipeline.saved, restored.pipelines.find((item) => item.id === pipeline.id)?.saved, "other pipelines keep their state");
    }
  });

  test("review 2: cost_limit_supported says when a max_cost_usd cap can work", () => {
    const file = (models: Array<Partial<StudioModel>>) => ({ models: models.map((model, index) => ({ id: `m${index}`, name: "M", model: "x", baseUrl: "https://api.openai.com/v1", contextWindow: 1000, ...model })) }) as unknown as ParsedPipelineFile;
    assert.equal(costLimitSupported(file([{}])), false, "no prices and no reported cost");
    assert.equal(costLimitSupported(file([{ inputCostPerMillion: 1, outputCostPerMillion: 2 }])), true);
    assert.equal(costLimitSupported(file([{ baseUrl: "https://openrouter.ai/api/v1" }])), true, "OpenRouter reports cost");
    assert.equal(costLimitSupported(file([{ baseUrl: "https://openrouter.ai/api/v1" }, {}])), false, "every model must qualify");
  });

  test("review 2 follow-up: the run webhook URL stays out of workspace backups", () => {
    const state = { ...initialState(), runSettings: { ...initialState().runSettings, webhookUrl: "https://ntfy.sh/secret-topic-123" } };
    const text = createWorkspaceBackup(state, []);
    assert.equal(text.includes("secret-topic-123"), false);
  });

  test("review 2 follow-up: a .docx is measured from its ZIP directory before it is unzipped", async () => {
    const document = new Document({ sections: [{ children: [new Paragraph("x".repeat(200_000))] }] });
    const bytes = new Uint8Array(await Packer.toBuffer(document));
    const size = zipUncompressedSize(bytes);
    assert.ok(size !== undefined && size > 200_000, `declared size ${size}`);
    assert.ok(bytes.length < size!, "the archive is smaller than what it unpacks to");
    assert.equal(zipUncompressedSize(new TextEncoder().encode("not a zip at all")), undefined);
    assert.equal(zipUncompressedSize(bytes.slice(0, bytes.length - 30)), undefined, "a truncated directory is refused");
  });

  test("review 2 follow-up: a retry that re-enters a join through one branch reuses the other branch's output", async () => {
    const node = (id: string, type: PipelineNode["type"], extra: Partial<PipelineNode> = {}): PipelineNode => ({ id, type, x: 0, y: 0, label: id, ...extra });
    const model: StudioModel = { id: "m", name: "M", model: "x", baseUrl: "https://api.example.com/v1", contextWindow: 100_000 };
    const graph: PipelineGraph = {
      nodes: [node("start", "start"), node("P", "model", { modelId: "m", prompt: "P" }), node("M1", "model", { modelId: "m", prompt: "M1" }),
        node("M2", "model", { modelId: "m", prompt: "M2" }), node("J", "model", { modelId: "m", prompt: "J" }),
        node("C", "check", { checkOperator: "contains", value: "M1 attempt 2", checkRetries: 2 }), node("out", "output")],
      edges: ([["start", "P", "out"], ["P", "M1", "out"], ["P", "M2", "out"], ["M1", "J", "out"], ["M2", "J", "out"], ["J", "C", "out"],
        ["C", "out", "pass"], ["C", "M1", "fail"]] as const).map(([from, to, port], index) => ({ id: `e${index}`, from, to, port })),
    };
    const run = async (resumeFrom?: unknown) => {
      const counts = new Map<string, number>();
      const joinInputs: string[] = [];
      const checkpoints: unknown[] = [];
      const complete: Complete = async (_model, messages) => {
        const system = messages.find((message) => message.role === "system")?.content ?? "";
        const count = (counts.get(system) ?? 0) + 1;
        counts.set(system, count);
        if (system === "J") { joinInputs.push(messages.at(-1)!.content); return { text: messages.at(-1)!.content, usage: { input: 1, output: 1 } }; }
        return { text: `${system} attempt ${count}`, usage: { input: 1, output: 1 } };
      };
      const events: PipelineEvent[] = [];
      for await (const event of runPipeline({
        graph, models: [model], input: "in", maxOutputTokens: 16, complete, maxCheckRetries: 2,
        onCheckpoint: (checkpoint) => checkpoints.push(JSON.parse(JSON.stringify(checkpoint))),
        ...(resumeFrom ? { resumeFrom: resumeFrom as never } : {}),
      })) events.push(event);
      return { last: events.at(-1)!, joinInputs, checkpoints };
    };
    const first = await run();
    assert.equal(first.last.type, "complete", JSON.stringify(first.last));
    assert.equal(first.joinInputs.length, 2);
    assert.match(first.joinInputs[1], /M2 attempt 1/, "the branch that did not re-run keeps its earlier output");
    assert.match(first.joinInputs[1], /M1 attempt 2/);
    assert.doesNotMatch(first.joinInputs[1], /M1 attempt 1/);
    // Resuming from a checkpoint taken after the first join still has what the join used.
    const afterJoin = first.checkpoints.find((checkpoint) => Array.isArray((checkpoint as { joined?: unknown }).joined));
    assert.ok(afterJoin, "checkpoints carry the join's last inputs");
    const resumed = await run(afterJoin);
    assert.equal(resumed.last.type, "complete", JSON.stringify(resumed.last));
  });

  test("follow-up: Off in Settings turns web research off even when the server has a default", () => {
    const previous = { provider: process.env.WHITTLE_SEARCH_PROVIDER, url: process.env.WHITTLE_SEARXNG_URL };
    process.env.WHITTLE_SEARCH_PROVIDER = "searxng";
    process.env.WHITTLE_SEARXNG_URL = "https://search.example.org";
    try {
      assert.deepEqual(webResearchRequest({ provider: "none", baseUrl: "" }), { provider: "none" });
      assert.equal(webResearchRequest(undefined), undefined, "no choice sends nothing");
      validateWebResearch({ provider: "none" });
      assert.throws(() => validateWebResearch({ provider: "none", baseUrl: "https://x.example" }), PipelineError);
      const off = withDefaultWebResearch({ input: "x", webResearch: { provider: "none" } as never });
      assert.equal("webResearch" in off, false, "explicit off reaches the runner as no provider");
      assert.deepEqual(withDefaultWebResearch({ input: "x" } as { input: string; webResearch?: never }).webResearch, { provider: "searxng", baseUrl: "https://search.example.org" }, "no choice uses the server default");
    } finally {
      if (previous.provider === undefined) delete process.env.WHITTLE_SEARCH_PROVIDER; else process.env.WHITTLE_SEARCH_PROVIDER = previous.provider;
      if (previous.url === undefined) delete process.env.WHITTLE_SEARXNG_URL; else process.env.WHITTLE_SEARXNG_URL = previous.url;
    }
  });

  test("follow-up: web app runs without a time limit get a default one (WHITTLE_RUN_MAX_TIME)", () => {
    assert.equal(defaultRunDurationMs({}), DEFAULT_RUN_MAX_DURATION_MS);
    assert.equal(DEFAULT_RUN_MAX_DURATION_MS, 12 * 3_600_000);
    assert.equal(defaultRunDurationMs({ WHITTLE_RUN_MAX_TIME: "1h30m" }), 90 * 60_000);
    assert.equal(defaultRunDurationMs({ WHITTLE_RUN_MAX_TIME: "off" }), undefined);
    assert.equal(defaultRunDurationMs({ WHITTLE_RUN_MAX_TIME: "garbage" }), DEFAULT_RUN_MAX_DURATION_MS, "a typo keeps the safe default");
    assert.equal(defaultRunDurationMs({ WHITTLE_RUN_MAX_TIME: "30d" }), 7 * 86_400_000, "capped at the runner's limit");
    assert.deepEqual(withDefaultDuration({ budget: { maxModelCalls: 5 } }, {}).budget, { maxModelCalls: 5, maxDurationMs: DEFAULT_RUN_MAX_DURATION_MS });
    assert.deepEqual(withDefaultDuration({ budget: { maxDurationMs: 60_000 } }, {}).budget, { maxDurationMs: 60_000 }, "a chosen limit wins");
    assert.equal(withDefaultDuration({} as { budget?: { maxDurationMs?: number } }, { WHITTLE_RUN_MAX_TIME: "off" }).budget, undefined);
  });

  test("follow-up: whittle doctor explains setup problems without printing key values", async () => {
    assert.deepEqual(parseArgs(["doctor", "--offline"]), { command: "doctor", offline: true, json: false });
    assert.deepEqual(parseEnvFile("# comment\nPORT=3000\n  # X=1\nA=\"quoted\"\nB=true   # inline\nnot a line"), { PORT: "3000", A: "quoted", B: "true   # inline" });
    const dir = mkdtempSync(path.join(tmpdir(), "whittle-doctor-"));
    writeFileSync(path.join(dir, "broken.whittle.json"), "{ not json");
    const probed: string[] = [];
    const checks = await runDoctor({
      env: { OPENROUTER_API_KEY: "sk-or-secret-value-123" },
      envFile: { path: "/etc/whittle/whittle.env", text: `WHITTLE_ACCESS_TOKEN=a-long-enough-token-123456\nPORT=3100\nWHITTLE_PIPELINES_DIR=${dir}\nPIPELINE_ALLOW_LOOPBACK=true # local\nWHITTLE_SEARCH_PROVIDER=searxng\nWHITTLE_SEARXNG_URL=http://127.0.0.1:8888\n` },
      nodeVersion: "v22.1.0", offline: false,
      probe: async (url) => { probed.push(url); if (url.includes("8888")) return 403; throw new Error("refused"); },
    });
    const text = formatChecks(checks);
    assert.match(text, /PIPELINE_ALLOW_LOOPBACK has a comment after its value/);
    assert.match(text, /PIPELINE_ALLOW_LOOPBACK is not true/, "the inline comment really keeps it off");
    assert.match(text, /Nothing is answering on port 3100/);
    assert.match(text, /refused JSON \(HTTP 403\)/);
    assert.match(text, /broken\.whittle\.json: cannot be read/);
    assert.match(text, /Model keys found: OPENROUTER_API_KEY/);
    assert.equal(text.includes("sk-or-secret-value-123"), false, "key values are never printed");
    assert.deepEqual(probed, ["http://127.0.0.1:3100/login", "http://127.0.0.1:8888/search?q=whittle&format=json"]);
    // Offline: no network requests at all.
    const quiet: string[] = [];
    const offline = await runDoctor({ env: { WHITTLE_ACCESS_TOKEN: "a-long-enough-token-123456" }, nodeVersion: "v18.0.0", offline: true, home: dir, probe: async (url) => { quiet.push(url); return 200; } });
    assert.deepEqual(quiet, []);
    assert.ok(offline.some((check) => check.status === "fail" && /too old/.test(check.title)));
  });
}
