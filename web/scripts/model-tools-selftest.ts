// Built-in model tools: web_search / fetch_page on Model blocks through loopback SearXNG and Brave
// fixtures, budgets, the default-off rule without a provider, Agent-to-Model normalization, resume
// with tools, key hygiene and validation of the new fields. No real network.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { runPipeline, withRunBudget } from "../lib/pipeline";
import { checkAbort, PipelineError } from "../lib/pipeline/limits";
import { createCustomHttp } from "../lib/pipeline/provider";
import { nodeTools, normalizeGraph, normalizeNode, webResearchFromEnv } from "../lib/pipeline/research";
import type { WebResearchConfig } from "../lib/pipeline/research";
import { RunManager, runRequestHash, validateRunStart } from "../lib/pipeline/jobs";
import type { RunStartRequest } from "../lib/pipeline/jobs";
import type { RunCheckpoint } from "../lib/pipeline/checkpoint";
import type {
  AgentTools, Complete, CompletionResult, CustomHttp, PipelineEvent, PipelineGraph, PipelineNode, StudioModel, ToolSpec,
} from "../lib/pipeline/types";
import { validateGraphIssues, validateRequest } from "../lib/pipeline/validation";
import { validatePipeline } from "../cli/engine";
import { initialState, restoreState, serializeState } from "../components/pipeline/studio-state";
import { backgroundRunBody } from "../components/pipeline/run-request";
import { restoreWebResearch, toolsPatch, webResearchProblem, webResearchRequest } from "../components/pipeline/web-research-settings";

type Test = (name: string, run: () => Promise<void> | void) => void;

const BRAVE_KEY = "synthetic-brave-tool-key-not-real";
const model: StudioModel = { id: "m", name: "m", model: "tool-model", baseUrl: "https://api.example.com/v1", contextWindow: 65_536 };
const node = (id: string, type: PipelineNode["type"], fields: Partial<PipelineNode> = {}): PipelineNode =>
  ({ id, type, x: 0, y: 0, label: id, ...fields });
const chain = (...nodes: PipelineNode[]): PipelineGraph => ({
  nodes, edges: nodes.slice(1).map((item, i) => ({ id: `e${i}`, from: nodes[i].id, to: item.id, port: "out" })),
});
const modelGraph = (fields: Partial<PipelineNode> = {}) => chain(node("s", "start"), node("m1", "model", { modelId: "m", prompt: "Research it.", ...fields }), node("o", "output"));

type Seen = { tools?: ToolSpec[]; messages: Array<{ role: string; content: string }> };
function scripted(script: CompletionResult[], seen: Seen[] = []): Complete {
  return async (_model, messages, _max, signal, _effort, tools) => {
    seen.push({ tools, messages: messages.map(({ role, content }) => ({ role, content })) });
    checkAbort(signal);
    const next = script.shift();
    if (!next) throw new PipelineError("response");
    return next;
  };
}
const toolCall = (id: string, name: string, args: object): CompletionResult =>
  ({ text: "", toolCalls: [{ id, name, arguments: JSON.stringify(args) }], usage: { input: 10, output: 5, cost: 0.001 } });
const answer = (text: string): CompletionResult => ({ text, usage: { input: 10, output: 5, cost: 0.001 } });

type Fixture = { url: (p: string) => string; hits: Array<{ url: string; token?: string }>; close: () => Promise<void> };
async function fixture(handler: (req: IncomingMessage, res: ServerResponse, url: URL) => void): Promise<Fixture> {
  const hits: Fixture["hits"] = [];
  const server = createServer((req, res) => {
    hits.push({ url: req.url ?? "", token: req.headers["x-subscription-token"] as string | undefined });
    handler(req, res, new URL(req.url ?? "/", "http://fixture.invalid"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: (p) => `http://127.0.0.1:${port}${p}`,
    hits,
    close: async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); },
  };
}

/** SearXNG at /searx, an article at /page, Brave at /brave (401 unless the synthetic key is sent). */
async function webFixture(): Promise<Fixture> {
  const ref: { server?: Fixture } = {};
  const server = await fixture((req, res, url) => {
    if (url.pathname === "/searx/search") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ results: [{ title: "Otter facts", url: ref.server!.url("/page"), content: "All about otters" }] }));
    } else if (url.pathname === "/page") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html><head><title>Otters</title></head><body><h1>Otters</h1><p>Otters hold hands while sleeping.</p></body></html>");
    } else if (url.pathname === "/brave") {
      res.writeHead(req.headers["x-subscription-token"] === BRAVE_KEY ? 200 : 401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ web: { results: [{ title: "Brave otters", url: "https://otters.example/", description: "<strong>otters</strong>" }] } }));
    } else { res.writeHead(404); res.end(); }
  });
  ref.server = server;
  return server;
}

async function collect(options: Partial<Parameters<typeof runPipeline>[0]> & { graph: PipelineGraph; complete: Complete }): Promise<PipelineEvent[]> {
  const events: PipelineEvent[] = [];
  for await (const event of runPipeline({ models: [model], input: "otters", maxOutputTokens: 64, ...options })) events.push(event);
  return events;
}

const stubFiles = (log: string[] = []): AgentTools => ({
  specs: [{ name: "read_file", description: "Read a file.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }],
  execute: async (call) => { log.push(call.name); return "file contents"; },
});

export function registerModelToolsTests(test: Test): void {
  test("model tools: a Model block searches and fetches through SearXNG fixtures, then answers", async () => {
    const server = await webFixture();
    try {
      const seen: Seen[] = [];
      const webResearch: WebResearchConfig = { provider: "searxng", baseUrl: server.url("/searx/") };
      const events = await collect({
        graph: modelGraph(), webResearch, customHttp: createCustomHttp({ allowLoopback: true, loopbackFromData: true }),
        complete: scripted([toolCall("c1", "web_search", { query: "otters sleeping", count: 3 }), toolCall("c2", "fetch_page", { url: server.url("/page") }), answer("Otters hold hands.")], seen),
      });
      const last = events.at(-1)!;
      assert.equal(last.type, "complete", JSON.stringify(last));
      assert.equal(last.output, "Otters hold hands.");
      assert.deepEqual(last.usage, { input: 30, output: 15, cost: 0.003 });
      assert.deepEqual(seen[0].tools?.map((spec) => spec.name), ["web_search", "fetch_page"]);
      assert.match(server.hits[0].url, /^\/searx\/search\?q=otters\+sleeping&format=json$/);
      const toolResults = seen[2].messages.filter((message) => message.role === "tool").map((message) => message.content);
      assert.match(toolResults[0], /Otter facts/);
      assert.match(toolResults[1], /Otters hold hands while sleeping/);
      const iterations = events.filter((event) => event.type === "node-iteration");
      assert.deepEqual(iterations.map((event) => [event.iteration, event.tool ?? null]), [[1, null], [1, "web_search"], [2, null], [2, "fetch_page"], [3, null]]);
      // A failing tool call goes back to the model as text; the run continues.
      const failSeen: Seen[] = [];
      const recovered = await collect({
        graph: modelGraph(), webResearch, customHttp: createCustomHttp({ allowLoopback: true, loopbackFromData: true }),
        complete: scripted([toolCall("c1", "fetch_page", { url: server.url("/missing") }), answer("done")], failSeen),
      });
      assert.equal(recovered.at(-1)!.output, "done");
      assert.match(failSeen[1].messages.at(-1)!.content, /^Error: /);
      // Loopback is for the configured search service only: a model can never point fetch_page at this machine,
      // even with PIPELINE_ALLOW_LOOPBACK on (a fetched page could tell it to probe local services).
      const probeSeen: Seen[] = [];
      const probed = server.hits.length;
      await collect({
        graph: modelGraph(), webResearch, customHttp: createCustomHttp({ allowLoopback: true }),
        complete: scripted([toolCall("c1", "fetch_page", { url: server.url("/page") }), answer("done")], probeSeen),
      });
      assert.match(probeSeen[1].messages.at(-1)!.content, /^Error: Loopback endpoints are disabled/);
      assert.equal(server.hits.length, probed, "the local service was never contacted");
    } finally { await server.close(); }
  });

  test("model tools: every call in the tool loop counts toward the run's model-call limit", async () => {
    const http: CustomHttp = async () => "1. **Result**\n   https://example.org/";
    const run = withRunBudget(scripted([toolCall("c1", "web_search", { query: "a" }), toolCall("c2", "web_search", { query: "b" }), answer("never")]), { maxModelCalls: 2 });
    const events = await collect({ graph: modelGraph(), webResearch: { provider: "searxng", baseUrl: "https://search.example.org" }, customHttp: http, complete: run.complete, signal: run.signal });
    run.dispose();
    assert.equal(events.at(-1)!.type, "error");
    assert.equal(run.stopReason()?.code, "budgetCalls");
    assert.equal(run.spent().modelCalls, 2);
    // The per-block step budget also applies.
    const capped = await collect({ graph: modelGraph({ maxSteps: 2 }), webResearch: { provider: "searxng", baseUrl: "https://search.example.org" }, customHttp: http,
      complete: scripted([toolCall("c1", "web_search", { query: "a" }), toolCall("c2", "web_search", { query: "b" })]) });
    assert.match(capped.at(-1)!.error ?? "", /step budget/);
  });

  test("model tools: web is off without a provider and when a block opts out; then it is a single plain call", async () => {
    for (const options of [{}, { webResearch: { provider: "searxng" as const, baseUrl: "https://search.example.org" }, graph: modelGraph({ tools: { web: false } }) }]) {
      const seen: Seen[] = [];
      const events = await collect({ graph: modelGraph(), ...options, complete: scripted([answer("plain")], seen) });
      assert.equal(events.at(-1)!.output, "plain");
      assert.equal(seen.length, 1);
      assert.equal(seen[0].tools, undefined);
      assert.equal(events.some((event) => event.type === "node-iteration"), false);
    }
    assert.deepEqual(nodeTools(node("x", "model"), true), { web: true, files: false });
    assert.deepEqual(nodeTools(node("x", "model", { modelMode: "orchestrator" }), true), { web: false, files: false });
    assert.deepEqual(nodeTools(node("x", "model", { modelMode: "assembler", tools: { files: true } }), true), { web: false, files: false });
    assert.deepEqual(nodeTools(node("x", "agent"), false), { web: false, files: true });
  });

  test("model tools: an Agent block normalizes to a Model block with file tools and runs identically", async () => {
    const agent = node("a", "agent", { modelId: "m", prompt: "Edit.", maxSteps: 5 });
    const normalized = normalizeNode(agent);
    assert.equal(normalized.type, "model");
    assert.deepEqual(normalized.tools, { files: true });
    assert.deepEqual(normalizeNode(normalized), normalized);
    const run = async (graph: PipelineGraph) => {
      const seen: Seen[] = [];
      const log: string[] = [];
      const events = await collect({ graph, agentTools: stubFiles(log), complete: scripted([toolCall("c1", "read_file", { path: "a.txt" }), answer("edited")], seen) });
      return { events, seen, log };
    };
    const fromAgent = await run(chain(node("s", "start"), agent, node("o", "output")));
    const fromModel = await run(chain(node("s", "start"), node("a", "model", { modelId: "m", prompt: "Edit.", maxSteps: 5, tools: { files: true } }), node("o", "output")));
    assert.deepEqual(fromAgent, fromModel);
    assert.deepEqual(fromAgent.log, ["read_file"]);
    assert.deepEqual(fromAgent.seen[0].tools?.map((spec) => spec.name), ["read_file"]);
    // Files and web together; without a file tool set, a files block still fails explicitly.
    const both = await collect({ graph: chain(node("s", "start"), agent, node("o", "output")), agentTools: stubFiles(), webResearch: { provider: "searxng", baseUrl: "https://search.example.org" },
      customHttp: async () => "results", complete: scripted([answer("ok")], []) });
    assert.equal(both.at(-1)!.output, "ok");
    const missing = await collect({ graph: chain(node("s", "start"), agent, node("o", "output")), complete: scripted([answer("x")]) });
    assert.match(missing.at(-1)!.error ?? "", /Agent tools are not available/);
    // Hashes, estimates and CLI reports treat both shapes the same.
    const base: RunStartRequest = { graph: chain(node("s", "start"), agent, node("o", "output")), models: [model], input: "x", maxOutputTokens: 64, pipelineName: "p" };
    assert.equal(runRequestHash(base), runRequestHash({ ...base, graph: normalizeGraph(base.graph) }));
    const report = validatePipeline({ name: "p", input: "", graph: chain(node("s", "start"), node("a", "model", { modelId: "m", tools: { files: true } }), node("o", "output")), models: [model], customBlocks: [] } as never, {});
    assert.equal(report.agentBlocks, 1);
    assert.equal(report.webToolBlocks, 0);
    const webReport = validatePipeline({ name: "p", input: "", graph: modelGraph(), models: [model], customBlocks: [] } as never, { WHITTLE_SEARCH_PROVIDER: "searxng", WHITTLE_SEARXNG_URL: "http://127.0.0.1:8888" });
    assert.equal(webReport.webToolBlocks, 1);
    assert.equal(webReport.webResearch, true);
  });

  test("model tools: a run with tools resumes from a checkpoint without repeating finished blocks", async () => {
    const graph = chain(node("s", "start"), node("m1", "model", { modelId: "m" }), node("m2", "model", { modelId: "m", tools: { web: false } }), node("o", "output"));
    const webResearch: WebResearchConfig = { provider: "searxng", baseUrl: "https://search.example.org" };
    const http: CustomHttp = async () => "1. **R**\n   https://example.org/";
    const checkpoints: RunCheckpoint[] = [];
    const full = await collect({ graph, webResearch, customHttp: http, onCheckpoint: (c) => checkpoints.push(c),
      complete: scripted([toolCall("c1", "web_search", { query: "q" }), answer("first"), answer("second")]) });
    assert.equal(full.at(-1)!.output, "second");
    // Checkpoints: after Start, after m1, after m2, after Output. Resume after m1: only m2 calls the model.
    const seen: Seen[] = [];
    const resumed = await collect({ graph, webResearch, customHttp: http, resumeFrom: JSON.parse(JSON.stringify(checkpoints[1])), complete: scripted([answer("second")], seen) });
    assert.equal(resumed.at(-1)!.output, "second");
    assert.equal(seen.length, 1);
    assert.deepEqual(resumed.at(-1)!.usage, full.at(-1)!.usage);
    // The resume hash covers the provider and address but never the key.
    const base: RunStartRequest = { graph, models: [model], input: "x", maxOutputTokens: 64, pipelineName: "p", webResearch: { provider: "brave", apiKey: BRAVE_KEY } };
    assert.equal(runRequestHash(base), runRequestHash({ ...base, webResearch: { provider: "brave", apiKey: "another-synthetic-key" } }));
    assert.notEqual(runRequestHash(base), runRequestHash({ ...base, webResearch }));
    assert.notEqual(runRequestHash(base), runRequestHash({ ...base, webResearch: undefined }));
  });

  test("model tools: the Brave key never appears in events, errors, history files or saved state", async () => {
    const server = await webFixture();
    const dir = mkdtempSync(path.join(os.tmpdir(), "whittle-tools-runs-"));
    try {
      const customHttp = createCustomHttp({ allowLoopback: true, braveEndpoint: server.url("/brave") });
      const seen: Seen[] = [];
      const events = await collect({ graph: modelGraph(), webResearch: { provider: "brave", apiKey: BRAVE_KEY }, customHttp,
        complete: scripted([toolCall("c1", "web_search", { query: "otters" }), answer("ok")], seen) });
      assert.equal(server.hits[0].token, BRAVE_KEY);
      assert.match(seen[1].messages.at(-1)!.content, /Brave otters/);
      assert.equal(JSON.stringify(events).includes(BRAVE_KEY), false);
      // A rejected key: the error text the model sees has no key in it.
      const badSeen: Seen[] = [];
      const bad = await collect({ graph: modelGraph(), webResearch: { provider: "brave", apiKey: "synthetic-wrong-key" }, customHttp,
        complete: scripted([toolCall("c1", "web_search", { query: "otters" }), answer("ok")], badSeen) });
      assert.match(badSeen[1].messages.at(-1)!.content, /^Error: /);
      assert.equal(JSON.stringify([bad, badSeen]).includes("synthetic-wrong-key"), false);
      // Brave without a key fails explicitly before any call.
      const noKey = await collect({ graph: modelGraph(), webResearch: { provider: "brave" }, customHttp, complete: scripted([answer("x")]) });
      assert.match(noKey.at(-1)!.error ?? "", /needs an API key/);
      // Background run: the history file never holds the key.
      const runs = new RunManager({ dir, complete: () => scripted([toolCall("c1", "web_search", { query: "otters" }), answer("ok")]), customHttp });
      const started = await runs.start(validateRunStart({ graph: modelGraph(), models: [model], input: "otters", maxOutputTokens: 64, pipelineName: "p", webResearch: { provider: "brave", apiKey: BRAVE_KEY } }));
      await runs.settled(started.id);
      assert.equal(runs.get(started.id)?.run.status, "completed");
      await new Promise((resolve) => setTimeout(resolve, 1700));
      const files = readdirSync(dir);
      assert.ok(files.length >= 1);
      for (const file of files) assert.equal(readFileSync(path.join(dir, file), "utf8").includes(BRAVE_KEY), false);
      // Workspace state: the key is memory-only.
      const state = { ...initialState(), webResearch: { provider: "brave" as const, baseUrl: "", apiKey: BRAVE_KEY } };
      const saved = serializeState(state);
      assert.equal(saved.includes(BRAVE_KEY), false);
      assert.deepEqual(restoreState(saved).webResearch, { provider: "brave", baseUrl: "" });
      assert.equal(restoreState(serializeState(initialState())).webResearch, undefined);
      // The request builder sends the key with the run (like model keys), nowhere else.
      const pipeline = { ...state.pipelines[0], saved: true };
      const body = backgroundRunBody(state, { graph: modelGraph(), customBlocks: [], input: "x", maxOutputTokens: 64 }, { runId: "r", pipeline, conversationId: "c" });
      assert.deepEqual(body.webResearch, { provider: "brave", apiKey: BRAVE_KEY });
      assert.equal("webResearch" in backgroundRunBody(initialState(), { graph: modelGraph(), customBlocks: [], input: "x", maxOutputTokens: 64 }, { runId: "r", pipeline, conversationId: "c" }), false);
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("model tools: validation of tools, maxSteps and the web research setting", () => {
    assert.deepEqual(validateGraphIssues(modelGraph({ tools: { web: true, files: true }, maxSteps: 8 }), [model]), []);
    for (const tools of [{ web: "yes" }, { other: true }, [], null, true]) {
      assert.ok(validateGraphIssues(modelGraph({ tools: tools as never }), [model]).some((issue) => issue.code === "node-fields"), JSON.stringify(tools));
    }
    assert.ok(validateGraphIssues(chain(node("s", "start"), node("c", "condition", { condition: "equals", value: "x", tools: { web: true } }), node("o", "output")), [model]).some((issue) => issue.code === "node-fields"));
    const orchestrated: PipelineGraph = {
      nodes: [node("s", "start"), node("or", "model", { modelId: "m", modelMode: "orchestrator", tools: { web: true } }), node("w", "model", { modelId: "m", modelMode: "worker" }), node("o", "output")],
      edges: [{ id: "a", from: "s", to: "or", port: "out" }, { id: "b", from: "or", to: "w", port: "out" }, { id: "c", from: "w", to: "o", port: "out" }],
    };
    assert.ok(validateGraphIssues(orchestrated, [model]).some((issue) => issue.code === "model-tools"));
    const request = (webResearch: unknown) => ({ mode: "pipeline", graph: modelGraph(), models: [model], input: "x", maxOutputTokens: 64, webResearch });
    validateRequest(request({ provider: "searxng", baseUrl: "http://localhost:8888" }));
    validateRequest(request({ provider: "brave", apiKey: BRAVE_KEY }));
    validateRequest(request({ provider: "brave" }));
    for (const bad of [{ provider: "google" }, { provider: "searxng" }, { provider: "searxng", baseUrl: "http://192.168.1.4:8888" },
      { provider: "searxng", baseUrl: "https://search.example.org", apiKey: BRAVE_KEY }, { provider: "brave", baseUrl: "https://x.example" },
      { provider: "brave", apiKey: "has space" }, { provider: "brave", extra: 1 }, "searxng"]) {
      assert.throws(() => validateRequest(request(bad)), (error: unknown) => error instanceof PipelineError && !error.message.includes(BRAVE_KEY), JSON.stringify(bad));
    }
    // Environment defaults (server mode, CLI, MCP).
    assert.deepEqual(webResearchFromEnv({ WHITTLE_SEARCH_PROVIDER: "searxng", WHITTLE_SEARXNG_URL: " http://127.0.0.1:8888 " }), { provider: "searxng", baseUrl: "http://127.0.0.1:8888" });
    assert.deepEqual(webResearchFromEnv({ WHITTLE_SEARCH_PROVIDER: "Brave", WHITTLE_BRAVE_KEY: BRAVE_KEY }), { provider: "brave", apiKey: BRAVE_KEY });
    assert.equal(webResearchFromEnv({ WHITTLE_SEARCH_PROVIDER: "searxng" }), undefined);
    assert.equal(webResearchFromEnv({}), undefined);
    // Client-side setting helpers.
    assert.deepEqual(restoreWebResearch({ provider: "brave", apiKey: BRAVE_KEY }), { provider: "brave", baseUrl: "" });
    assert.equal(restoreWebResearch("junk"), undefined, "no choice: the server default applies");
    assert.deepEqual(restoreWebResearch({ provider: "none" }), { provider: "none", baseUrl: "" }, "an explicit Off is kept");
    assert.match(webResearchProblem({ provider: "searxng", baseUrl: "" }) ?? "", /SearXNG address/);
    assert.match(webResearchProblem({ provider: "searxng", baseUrl: "http://10.0.0.2" }) ?? "", /https/);
    assert.match(webResearchProblem({ provider: "brave", baseUrl: "" }) ?? "", /API key/);
    assert.equal(webResearchRequest({ provider: "brave", baseUrl: "" }), undefined);
    assert.deepEqual(webResearchRequest({ provider: "none", baseUrl: "http://localhost:8888" }), { provider: "none" }, "Off is sent so it can override the server default");
    assert.deepEqual(webResearchRequest({ provider: "searxng", baseUrl: " http://localhost:8888 " }), { provider: "searxng", baseUrl: "http://localhost:8888" });
    // Inspector patches store only deviations from the defaults.
    assert.deepEqual(toolsPatch(node("m", "model"), "web", false), { tools: { web: false } });
    assert.deepEqual(toolsPatch(node("m", "model", { tools: { web: false } }), "web", true), { tools: undefined });
    assert.deepEqual(toolsPatch(node("m", "model"), "files", true), { tools: { files: true } });
  });
}
