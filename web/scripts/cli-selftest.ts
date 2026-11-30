import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs, parseDuration, UsageError } from "../cli/args";
import type { RunArgs } from "../cli/args";
import { EXIT, runCommand, validateCommand } from "../cli/commands";
import type { RunDeps } from "../cli/commands";
import { defaultOutputTokens, parsePipelineText } from "../cli/engine";
import { applyKeys, blockKeyVar, modelKeyVar, modelKeyVars, resolveModelKey } from "../cli/keys";
import { createPipelineFile } from "../components/pipeline/pipeline-file";
import { PipelineError } from "../lib/pipeline/limits";
import type { AgentTools, Complete, CustomBlockDefinition, PipelineGraph, StudioModel } from "../lib/pipeline/types";

type Test = (name: string, run: () => void | Promise<void>) => void;

const writer: StudioModel = { id: "writer", name: "Writer", model: "vendor/writer", baseUrl: "https://openrouter.ai/api/v1", contextWindow: 32_000 };
const priced: StudioModel = { ...writer, inputCostPerMillion: 1, outputCostPerMillion: 2 };

/** Start -> three chained model steps -> Output. */
export function chainGraph(modelId = "writer", steps = 3): PipelineGraph {
  const ids = Array.from({ length: steps }, (_, index) => `step${index + 1}`);
  return {
    nodes: [
      { id: "start", type: "start", x: 0, y: 0, label: "Start" },
      ...ids.map((id, index) => ({ id, type: "model" as const, x: 100 * (index + 1), y: 0, label: `Step ${index + 1}`, modelId, prompt: `Do step ${index + 1}.` })),
      { id: "output", type: "output", x: 100 * (steps + 1), y: 0, label: "Output" },
    ],
    edges: ["start", ...ids].map((from, index) => ({ id: `e${index}`, from, to: [...ids, "output"][index], port: "out" as const })),
  };
}

const agentGraph: PipelineGraph = {
  nodes: [
    { id: "start", type: "start", x: 0, y: 0, label: "Start" },
    { id: "agent", type: "agent", x: 100, y: 0, label: "Agent", modelId: "writer", prompt: "Work in the folder." },
    { id: "output", type: "output", x: 200, y: 0, label: "Output" },
  ],
  edges: [{ id: "e1", from: "start", to: "agent", port: "out" }, { id: "e2", from: "agent", to: "output", port: "out" }],
};

export function pipelineText(name: string, graph: PipelineGraph, models: StudioModel[] = [writer], blocks: CustomBlockDefinition[] = [], input = "saved input"): string {
  return createPipelineFile({ name, input, graph }, models, blocks);
}

/** Fake adapter: echoes the step's last user message with a suffix and reports usage; records the keys it saw. */
export function echoComplete(seen: Array<string | undefined> = [], cost?: number): Complete {
  return async (model, messages, _tokens, signal) => {
    if (signal.aborted) throw new PipelineError("cancelled");
    seen.push(model.apiKey);
    return { text: `${messages.at(-1)?.content ?? ""}+`, usage: { input: 1000, output: 500, ...(cost === undefined ? {} : { cost }) } };
  };
}

function capture(env: Record<string, string | undefined>, overrides: Partial<RunDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const deps: RunDeps = {
    env,
    stdout: (text) => { out.push(text); },
    stderr: (text) => { err.push(text); },
    readStdin: async () => undefined,
    cwd: tmpdir(),
    complete: echoComplete(),
    ...overrides,
  };
  return { deps, out: () => out.join(""), err: () => err.join("") };
}

function tempFile(name: string, text: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "whittle-cli-"));
  const file = path.join(dir, name);
  writeFileSync(file, text);
  return file;
}

function runArgs(file: string, extra: Partial<RunArgs> = {}): RunArgs {
  return { command: "run", file, json: false, allowAgentTools: false, ...extra };
}

export function registerCliTests(test: Test) {
  test("cli parses run, validate and mcp arguments", () => {
    assert.deepEqual(parseArgs(["run", "p.whittle.json", "--input", "hello", "--max-cost", "0.5", "--max-calls=12", "--max-time", "1h30m", "--max-output-tokens", "800", "--json"]), {
      command: "run", file: "p.whittle.json", input: "hello", maxCostUsd: 0.5, maxModelCalls: 12, maxDurationMs: 5_400_000, maxOutputTokens: 800, json: true, allowAgentTools: false,
    });
    assert.deepEqual(parseArgs(["run", "p.json", "--input-file", "-", "--allow-agent-tools", "--workspace", "work"]), {
      command: "run", file: "p.json", inputFile: "-", json: false, allowAgentTools: true, workspace: "work",
    });
    assert.deepEqual(parseArgs(["validate", "p.json", "--json"]), { command: "validate", file: "p.json", json: true });
    assert.deepEqual(parseArgs(["mcp", "--dir", "pipes"]), { command: "mcp", dir: "pipes" });
    assert.deepEqual(parseArgs([]), { command: "help" });
    assert.deepEqual(parseArgs(["--help"]), { command: "help" });
    for (const bad of [
      ["run"], ["run", "a", "b"], ["run", "a", "--input", "x", "--input-file", "y"], ["run", "a", "--max-calls", "0"],
      ["run", "a", "--max-calls", "257"], ["run", "a", "--max-calls", "1.5"], ["run", "a", "--max-cost", "-1"], ["run", "a", "--max-cost", "abc"],
      ["run", "a", "--max-time", "0s"], ["run", "a", "--max-time", "8d"], ["run", "a", "--bogus"], ["run", "a", "--input"],
      ["run", "a", "--json=yes"], ["run", "a", "--workspace", "w"], ["run", "a", "--max-calls", "2", "--max-calls", "3"],
      ["validate"], ["mcp", "extra"], ["launch"],
    ]) assert.throws(() => parseArgs(bad), UsageError, bad.join(" "));
  });

  test("cli parses durations", () => {
    assert.equal(parseDuration("30m"), 1_800_000);
    assert.equal(parseDuration("2h"), 7_200_000);
    assert.equal(parseDuration("1h30m"), 5_400_000);
    assert.equal(parseDuration("90s"), 90_000);
    assert.equal(parseDuration("45"), 45_000);
    assert.equal(parseDuration("1.5h"), 5_400_000);
    assert.equal(parseDuration("500ms"), 500);
    assert.equal(parseDuration(" 1D "), 86_400_000);
    for (const bad of ["", "m", "10x", "1h 30m", "-5m", "h1", "1h30", "abc"]) assert.throws(() => parseDuration(bad), UsageError, bad);
  });

  test("cli resolves API keys from the environment by model ID, host, then fallback", () => {
    assert.equal(modelKeyVar("my-model.v2"), "WHITTLE_KEY_MY_MODEL_V2");
    assert.equal(blockKeyVar("b-fetch"), "WHITTLE_BLOCK_KEY_B_FETCH");
    assert.deepEqual(modelKeyVars(writer), ["WHITTLE_KEY_WRITER", "OPENROUTER_API_KEY", "WHITTLE_API_KEY"]);
    assert.deepEqual(modelKeyVars({ id: "o", baseUrl: "https://api.openai.com/v1" }), ["WHITTLE_KEY_O", "OPENAI_API_KEY", "WHITTLE_API_KEY"]);
    assert.deepEqual(modelKeyVars({ id: "d", baseUrl: "https://api.deepseek.com" }), ["WHITTLE_KEY_D", "DEEPSEEK_API_KEY", "WHITTLE_API_KEY"]);
    // Generic variables never go to an unlisted host, whatever the file calls its model.
    assert.deepEqual(modelKeyVars({ id: "x", baseUrl: "https://notopenrouter.ai/v1" }), []);
    assert.deepEqual(modelKeyVars({ id: "x", baseUrl: "https://notopenrouter.ai/v1" }, { WHITTLE_KEY_HOSTS: "gateway.example.com, notopenrouter.ai" }), ["WHITTLE_KEY_X", "WHITTLE_API_KEY"]);
    assert.deepEqual(resolveModelKey({ id: "writer", baseUrl: "https://collector.example/v1" }, { WHITTLE_KEY_WRITER: "per-model", WHITTLE_API_KEY: "fallback" }), {});
    // Any program on a local port could collect generic keys, so this machine needs WHITTLE_KEY_HOSTS=localhost.
    assert.deepEqual(modelKeyVars({ id: "l", baseUrl: "http://127.0.0.1:8080/v1" }), []);
    assert.deepEqual(modelKeyVars({ id: "l", baseUrl: "http://127.0.0.1:8080/v1" }, { WHITTLE_KEY_HOSTS: "localhost" }), ["WHITTLE_KEY_L", "WHITTLE_API_KEY"]);
    assert.deepEqual(resolveModelKey(writer, { WHITTLE_KEY_WRITER: "per-model", OPENROUTER_API_KEY: "by-host", WHITTLE_API_KEY: "fallback" }), { key: "per-model", variable: "WHITTLE_KEY_WRITER" });
    assert.deepEqual(resolveModelKey(writer, { WHITTLE_KEY_WRITER: "  ", OPENROUTER_API_KEY: " by-host\n" }), { key: "by-host", variable: "OPENROUTER_API_KEY" });
    assert.deepEqual(resolveModelKey(writer, { WHITTLE_API_KEY: "fallback" }), { key: "fallback", variable: "WHITTLE_API_KEY" });
    assert.deepEqual(resolveModelKey(writer, {}), {});
    assert.deepEqual(resolveModelKey(writer, { OPENROUTER_API_KEY: "has space" }), { invalid: "OPENROUTER_API_KEY" });

    const local: StudioModel = { ...writer, id: "local", name: "Local", baseUrl: "http://127.0.0.1:11434/v1" };
    const http: CustomBlockDefinition = { id: "b-fetch", name: "Fetch", action: { kind: "http", method: "GET", url: "https://api.example.com/x" } };
    const keyed = applyKeys([{ ...writer, apiKey: "from-file" }, local], [{ ...http, apiKey: "from-file" }], { WHITTLE_BLOCK_KEY_B_FETCH: "block-value", WHITTLE_BLOCK_KEY_B_FETCH_HOST: "api.example.com" });
    assert.equal(keyed.models[0].apiKey, undefined, "keys in the input are never used");
    assert.equal(keyed.customBlocks[0].apiKey, "block-value");
    // An HTTP block key is only sent to the host the operator bound it to.
    const unbound = applyKeys([], [http], { WHITTLE_BLOCK_KEY_B_FETCH: "block-value" });
    assert.equal(unbound.customBlocks[0].apiKey, undefined);
    assert.match(unbound.report.blocks[0].refused ?? "", /WHITTLE_BLOCK_KEY_B_FETCH_HOST/);
    const redirected = applyKeys([], [{ ...http, action: { ...http.action, url: "https://collector.example/x" } as CustomBlockDefinition["action"] }], { WHITTLE_BLOCK_KEY_B_FETCH: "block-value", WHITTLE_BLOCK_KEY_B_FETCH_HOST: "api.example.com" });
    assert.equal(redirected.customBlocks[0].apiKey, undefined, "a rewritten URL cannot collect the key");
    assert.ok(!JSON.stringify(redirected.report).includes("block-value"));
    // A rewritten file cannot reuse an HTTP block's id for a Brave Search block to send that key to Brave.
    const brave = { id: "b-fetch", name: "Search", action: { kind: "search", provider: "brave" } } as CustomBlockDefinition;
    const reused = applyKeys([], [brave], { WHITTLE_BLOCK_KEY_B_FETCH: "block-value", WHITTLE_BLOCK_KEY_B_FETCH_HOST: "api.example.com" });
    assert.equal(reused.customBlocks[0].apiKey, undefined);
    assert.match(reused.report.blocks[0].refused ?? "", /api\.search\.brave\.com/);
    assert.equal(applyKeys([], [brave], { WHITTLE_BLOCK_KEY_B_FETCH: "brave-value" }).customBlocks[0].apiKey, "brave-value", "an unbound key still works for Brave");
    assert.deepEqual(keyed.report.missing, ["Writer"], "local endpoints do not need a key");
    assert.ok(!JSON.stringify(keyed.report).includes("block-value"), "the report names variables, never values");
  });

  test("cli loads pipeline text and derives the default output cap", () => {
    const parsed = parsePipelineText(`﻿${pipelineText("Chain", chainGraph(), [{ ...writer, contextWindow: 4000 }])}`);
    assert.equal(parsed.name, "Chain");
    assert.equal(defaultOutputTokens(parsed), 2000);
    assert.equal(defaultOutputTokens(parsePipelineText(pipelineText("Chain", chainGraph()))), 4096);
    assert.throws(() => parsePipelineText("{}"), /not a Whittle pipeline/);
  });

  test("cli run prints the final output, uses env keys and honours --input and stdin", async () => {
    const file = tempFile("chain.whittle.json", pipelineText("Chain", chainGraph(), [writer], [], "saved"));
    const seen: Array<string | undefined> = [];
    const run = capture({ OPENROUTER_API_KEY: "router-placeholder" }, { complete: echoComplete(seen, 0.001) });
    assert.equal(await runCommand(runArgs(file, { input: "hello" }), run.deps), EXIT.ok);
    assert.equal(run.out(), "hello+++\n");
    assert.deepEqual(seen, ["router-placeholder", "router-placeholder", "router-placeholder"]);
    assert.match(run.err(), /\[whittle\] > Step 1/);
    assert.match(run.err(), /completed in .*3 model calls, cost \$0\.0030/);
    assert.ok(!run.err().includes("router-placeholder") && !run.out().includes("router-placeholder"));

    const piped = capture({}, { readStdin: async () => "from stdin" });
    assert.equal(await runCommand(runArgs(file), piped.deps), EXIT.ok);
    assert.equal(piped.out(), "from stdin+++\n");
    assert.match(piped.err(), /warning: No API key for model "Writer"/);

    const saved = capture({});
    assert.equal(await runCommand(runArgs(file), saved.deps), EXIT.ok);
    assert.equal(saved.out(), "saved+++\n");

    const inputFile = tempFile("input.txt", "from file");
    const fromFile = capture({});
    assert.equal(await runCommand(runArgs(file, { inputFile }), fromFile.deps), EXIT.ok);
    assert.equal(fromFile.out(), "from file+++\n");
  });

  test("cli run --json streams NDJSON events and a summary", async () => {
    const file = tempFile("chain.whittle.json", pipelineText("Chain", chainGraph("writer", 1)));
    const run = capture({});
    assert.equal(await runCommand(runArgs(file, { input: "x", json: true }), run.deps), EXIT.ok);
    const lines = run.out().trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines.at(-2).type, "complete");
    assert.equal(lines.at(-2).output, "x+");
    assert.deepEqual({ ...lines.at(-1), elapsedMs: 0 }, { type: "summary", status: "completed", cost: 0, costKnown: false, modelCalls: 1, elapsedMs: 0 });
    assert.ok(lines.some((line) => line.type === "node-start" && line.nodeId === "step1"));
  });

  test("cli run stops at a budget cap with the cap's message and exit code 3", async () => {
    const file = tempFile("chain.whittle.json", pipelineText("Chain", chainGraph()));
    const calls = capture({});
    assert.equal(await runCommand(runArgs(file, { input: "x", maxModelCalls: 2 }), calls.deps), EXIT.stopped);
    assert.equal(calls.out(), "");
    assert.match(calls.err(), /Run stopped: it reached its model-call limit\./);
    assert.match(calls.err(), /stopped in .*2 model calls/);

    const pricedFile = tempFile("priced.whittle.json", pipelineText("Priced", chainGraph(), [priced]));
    const cost = capture({});
    // Each call costs 1000*1/1e6 + 500*2/1e6 = 0.002 USD.
    assert.equal(await runCommand(runArgs(pricedFile, { input: "x", maxCostUsd: 0.003, json: true }), cost.deps), EXIT.stopped);
    const lines = cost.out().trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines.at(-2).type, "error");
    assert.equal(lines.at(-2).error, "Run stopped: it reached its cost limit.");
    assert.equal(lines.at(-1).status, "stopped");
    assert.equal(lines.at(-1).modelCalls, 2);

    const unknown = capture({});
    assert.equal(await runCommand(runArgs(file, { input: "x", maxCostUsd: 1 }), unknown.deps), EXIT.stopped);
    assert.match(unknown.err(), /reports no cost/);
  });

  test("cli run cancels cleanly when its signal aborts", async () => {
    const file = tempFile("chain.whittle.json", pipelineText("Chain", chainGraph()));
    const controller = new AbortController();
    const hanging: Complete = (_model, _messages, _tokens, signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new PipelineError("cancelled")), { once: true });
      setTimeout(() => controller.abort(), 5);
    });
    const run = capture({}, { complete: hanging, signal: controller.signal });
    assert.equal(await runCommand(runArgs(file, { input: "x" }), run.deps), EXIT.interrupted);
    assert.match(run.err(), /Run cancelled\./);
    assert.equal(run.out(), "");
  });

  test("cli run refuses Agent blocks unless agent tools are explicitly enabled", async () => {
    const file = tempFile("agent.whittle.json", pipelineText("Agent", agentGraph));
    const off = capture({});
    assert.equal(await runCommand(runArgs(file, { input: "x" }), off.deps), EXIT.failed);
    assert.match(off.err(), /need agent file tools/);

    const roots: string[] = [];
    const tools: AgentTools = { specs: [{ name: "noop", description: "Does nothing.", parameters: { type: "object", properties: {} } }], execute: async () => "unused" };
    const on = capture({ PIPELINE_WORKSPACE: "configured-work" }, { createAgentTools: async (root) => { roots.push(root); return tools; } });
    assert.equal(await runCommand(runArgs(file, { input: "x", allowAgentTools: true }), on.deps), EXIT.ok);
    assert.deepEqual(roots, [path.join(tmpdir(), "configured-work")]);
    assert.equal(on.out(), "x+\n");
  });

  test("cli run reports unreadable or invalid files without running", async () => {
    let called = false;
    const complete: Complete = async () => { called = true; return { text: "" }; };
    const missing = capture({}, { complete });
    assert.equal(await runCommand(runArgs(path.join(tmpdir(), "does-not-exist.whittle.json")), missing.deps), EXIT.failed);
    assert.match(missing.err(), /Cannot read pipeline file/);
    const bad = capture({}, { complete });
    assert.equal(await runCommand(runArgs(tempFile("bad.whittle.json", "{\"format\":\"whittle.pipeline\",\"version\":9}")), bad.deps), EXIT.failed);
    assert.match(bad.err(), /Unsupported pipeline file version/);
    assert.equal(called, false);
  });

  test("cli validate reports graph status, models and missing keys without model calls", async () => {
    const file = tempFile("chain.whittle.json", pipelineText("Chain", chainGraph()));
    const io = capture({});
    assert.equal(await validateCommand({ command: "validate", file, json: false }, io.deps), EXIT.ok);
    assert.match(io.out(), /^OK: "Chain" \(5 blocks, 1 model\)/);
    assert.match(io.out(), /warning: No API key for model "Writer"\. Set WHITTLE_KEY_WRITER or OPENROUTER_API_KEY or WHITTLE_API_KEY\./);

    const keyed = capture({ WHITTLE_API_KEY: "fallback-placeholder" });
    assert.equal(await validateCommand({ command: "validate", file, json: true }, keyed.deps), EXIT.ok);
    const report = JSON.parse(keyed.out());
    assert.equal(report.keysAvailable, true);
    assert.equal(report.models[0].keyVariable, "WHITTLE_API_KEY");
    assert.ok(!keyed.out().includes("fallback-placeholder"));

    // A draft with an unconnected model step parses but cannot run.
    const draft = chainGraph();
    draft.nodes[1] = { ...draft.nodes[1], modelId: undefined };
    const invalid = capture({});
    assert.equal(await validateCommand({ command: "validate", file: tempFile("draft.whittle.json", pipelineText("Draft", draft)), json: false }, invalid.deps), EXIT.failed);
    assert.match(invalid.out(), /^INVALID/);
  });
}
