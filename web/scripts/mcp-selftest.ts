import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { UsageError } from "../cli/args";
import { createMcpHandlers, mcpConfigFromEnv, McpToolError } from "../cli/mcp/handlers";
import type { McpConfig } from "../cli/mcp/handlers";
import { PipelineError } from "../lib/pipeline/limits";
import type { Complete, CustomHttp } from "../lib/pipeline/types";
import { chainGraph, echoComplete, pipelineText } from "./cli-selftest";

type Test = (name: string, run: () => void | Promise<void>) => void;

const config: McpConfig = { defaultMaxModelCalls: 50, defaultMaxDurationMs: 30 * 60_000, maxWaitMs: 5_000, agentTools: false };
const noHttp: CustomHttp = async () => { throw new PipelineError("customProvider"); };

function folder() {
  const base = mkdtempSync(path.join(tmpdir(), "whittle-mcp-"));
  const dir = path.join(base, "pipelines");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "chain.whittle.json"), pipelineText("Daily chain", chainGraph()));
  writeFileSync(path.join(dir, "broken.whittle.json"), "{ not json");
  writeFileSync(path.join(dir, "notes.txt"), "ignored");
  writeFileSync(path.join(base, "outside.whittle.json"), pipelineText("Outside", chainGraph()));
  symlinkSync(path.join(base, "outside.whittle.json"), path.join(dir, "escape.whittle.json"));
  return { base, dir };
}

function handlers(dir: string, complete: Complete = echoComplete(), env: Record<string, string> = {}, overrides: Partial<McpConfig> = {}) {
  return createMcpHandlers({ dir, env, complete, customHttp: noHttp, config: { ...config, ...overrides } });
}

async function rejects(promise: Promise<unknown>, pattern: RegExp) {
  await assert.rejects(promise, (error: unknown) => error instanceof McpToolError && pattern.test(error.message));
}

export function registerMcpTests(test: Test) {
  test("MCP caps from the operator are ceilings an agent cannot raise", async () => {
    const { dir } = folder();
    const mcp = handlers(dir, echoComplete(), {}, { defaultMaxModelCalls: 5, defaultMaxDurationMs: 60_000, defaultMaxCostUsd: 1 });
    const result = await mcp.runPipeline({ name: "chain", input: "go", max_model_calls: 200, max_duration_seconds: 86_400, max_cost_usd: 500, wait: true });
    assert.deepEqual(result.budget, { max_cost_usd: 1, max_model_calls: 5, max_duration_seconds: 60 });
    const lower = await mcp.runPipeline({ name: "chain", input: "go", max_model_calls: 2, max_cost_usd: 0.5, wait: true });
    assert.deepEqual(lower.budget, { max_cost_usd: 0.5, max_model_calls: 2, max_duration_seconds: 60 });
  });

  test("MCP list_pipelines and validate_pipeline report descriptions and example inputs", async () => {
    const { dir } = folder();
    const mcp = handlers(dir);
    const json = (await mcp.getPipeline({ name: "chain", format: "json" })).content;
    const file = JSON.parse(json); file.pipeline.description = "Writes a daily summary."; file.pipeline.exampleInput = "today's notes";
    await mcp.savePipeline({ content: JSON.stringify(file), file_name: "described" });
    const listed = (await mcp.listPipelines()).pipelines.find((item) => item.file === "described.whittle.json")!;
    assert.equal(listed.description, "Writes a daily summary.");
    assert.equal(listed.example_input, "today's notes");
    const validated = await mcp.validatePipeline({ name: "described" });
    assert.equal((validated as Record<string, unknown>).description, "Writes a daily summary.");
    const plain = (await mcp.listPipelines()).pipelines.find((item) => item.file === "chain.whittle.json")!;
    assert.equal("description" in plain, false);
  });

  test("MCP save_pipeline stores validated JSON from shared text and get_pipeline shares it back", async () => {
    const { dir } = folder();
    const mcp = handlers(dir);
    const shared = await mcp.getPipeline({ name: "chain" });
    assert.equal(shared.format, "markdown");
    assert.match(shared.content, /```whittle-pipeline/);
    const saved = await mcp.savePipeline({ content: `Here you go:\n\n${shared.content}`, file_name: "copy-of-chain" });
    assert.equal(saved.file, "copy-of-chain.whittle.json");
    const stored = readFileSync(path.join(dir, "copy-of-chain.whittle.json"), "utf8");
    assert.equal(JSON.parse(stored).format, "whittle.pipeline");
    assert.ok(!stored.includes("apiKey"));
    await rejects(mcp.savePipeline({ content: shared.content, file_name: "copy-of-chain" }), /already exists/);
    assert.equal((await mcp.savePipeline({ content: shared.content, file_name: "copy-of-chain", overwrite: true })).saved, true);
    await rejects(mcp.savePipeline({ content: shared.content, file_name: "../escape" }), /not a regular file/);
    await rejects(mcp.savePipeline({ content: "not a pipeline" }), /not valid JSON|invalid/);
    const json = await mcp.getPipeline({ name: "copy-of-chain", format: "json" });
    assert.equal(JSON.parse(json.content).format, "whittle.pipeline");
  });

  test("mcp config applies safe defaults and validates overrides", () => {
    assert.deepEqual(mcpConfigFromEnv({}), { defaultMaxModelCalls: 50, defaultMaxDurationMs: 1_800_000, maxWaitMs: 120_000, agentTools: false });
    assert.deepEqual(
      mcpConfigFromEnv({ WHITTLE_MCP_MAX_CALLS: "10", WHITTLE_MCP_MAX_TIME: "2h", WHITTLE_MCP_MAX_COST: "1.5", WHITTLE_MCP_WAIT_TIMEOUT: "30s", WHITTLE_ALLOW_AGENT_TOOLS: "true" }),
      { defaultMaxModelCalls: 10, defaultMaxDurationMs: 7_200_000, defaultMaxCostUsd: 1.5, maxWaitMs: 30_000, agentTools: true },
    );
    for (const env of [{ WHITTLE_MCP_MAX_CALLS: "999" }, { WHITTLE_MCP_MAX_CALLS: "0" }, { WHITTLE_MCP_MAX_TIME: "30d" }, { WHITTLE_MCP_MAX_COST: "-2" }, { WHITTLE_MCP_WAIT_TIMEOUT: "2h" }]) {
      assert.throws(() => mcpConfigFromEnv(env), UsageError, JSON.stringify(env));
    }
  });

  test("mcp list_pipelines describes files in the folder without following escapes", async () => {
    const { dir } = folder();
    const result = await handlers(dir, echoComplete(), { OPENROUTER_API_KEY: "router-placeholder" }).listPipelines();
    assert.deepEqual(result.pipelines.map((item) => item.file), ["broken.whittle.json", "chain.whittle.json", "escape.whittle.json"]);
    const chain = result.pipelines.find((item) => item.file === "chain.whittle.json")!;
    assert.equal(chain.name, "Daily chain");
    assert.equal(chain.blocks, 5);
    assert.equal(chain.valid, true);
    assert.equal(chain.keys_available, true);
    assert.deepEqual(chain.models, [{ name: "Writer", model: "vendor/writer", host: "openrouter.ai", key_available: true }]);
    assert.match(String(result.pipelines.find((item) => item.file === "escape.whittle.json")!.error), /outside the pipelines folder/);
    assert.match(String(result.pipelines.find((item) => item.file === "broken.whittle.json")!.error), /not valid JSON/);
    assert.ok(!JSON.stringify(result).includes("router-placeholder"));
    const missing = await handlers(dir).listPipelines();
    assert.equal(missing.pipelines.find((item) => item.file === "chain.whittle.json")!.keys_available, false);
  });

  test("mcp rejects path traversal, absolute paths, hidden files and symlink escapes", async () => {
    const { dir } = folder();
    const mcp = handlers(dir);
    for (const name of ["../outside.whittle.json", "../outside", "/etc/passwd", "sub/chain", "..\\outside", ".hidden", "..", "chain\0.whittle.json"]) {
      await rejects(mcp.validatePipeline({ name }), /not a path/);
      await rejects(mcp.runPipeline({ name, input: "x" }), /not a path/);
    }
    await rejects(mcp.validatePipeline({ name: "escape" }), /outside the pipelines folder/);
    await rejects(mcp.validatePipeline({ name: "missing" }), /No pipeline named/);
    await rejects(mcp.validatePipeline({}), /name is required/);
    await rejects(mcp.validatePipeline("chain"), /must be an object/);
  });

  test("mcp validate_pipeline accepts file names and display names", async () => {
    const { dir } = folder();
    const mcp = handlers(dir);
    const byFile = await mcp.validatePipeline({ name: "chain.whittle.json" });
    assert.equal(byFile.valid, true);
    assert.equal(byFile.file, "chain.whittle.json");
    assert.match(byFile.warnings.join(" "), /No API key for model "Writer"/);
    assert.equal((await mcp.validatePipeline({ name: "chain" })).name, "Daily chain");
    assert.equal((await mcp.validatePipeline({ name: "Daily chain" })).file, "chain.whittle.json");
  });

  test("mcp run_pipeline with wait returns the output, default caps and env keys", async () => {
    const { dir } = folder();
    const seen: Array<string | undefined> = [];
    const mcp = handlers(dir, echoComplete(seen, 0.01), { WHITTLE_KEY_WRITER: "model-placeholder" });
    const result = await mcp.runPipeline({ name: "chain", input: "go", wait: true });
    assert.equal(result.status, "completed");
    assert.equal(result.output, "go+++");
    assert.equal(result.model_calls, 3);
    assert.equal(result.cost_usd, 0.03);
    assert.deepEqual(result.budget, { max_model_calls: 50, max_duration_seconds: 1800 });
    assert.deepEqual(seen, ["model-placeholder", "model-placeholder", "model-placeholder"]);
    assert.ok(result.recent_events.length > 0 && result.recent_events.length <= 20);
    assert.ok(result.recent_events.some((event) => event.block === "Step 1"));
    assert.ok(!JSON.stringify(result).includes("model-placeholder"));
    const fetched = await mcp.getRun({ run_id: result.run_id });
    assert.equal(fetched.status, "completed");
    assert.equal(fetched.output, "go+++");
  });

  test("mcp run_pipeline validates caps and reports a budget stop as stopped", async () => {
    const { dir } = folder();
    const mcp = handlers(dir);
    await rejects(mcp.runPipeline({ name: "chain", max_model_calls: 0 }), /max_model_calls/);
    await rejects(mcp.runPipeline({ name: "chain", max_model_calls: 300 }), /max_model_calls/);
    await rejects(mcp.runPipeline({ name: "chain", max_cost_usd: -1 }), /max_cost_usd/);
    await rejects(mcp.runPipeline({ name: "chain", max_duration_seconds: 0.5 }), /max_duration_seconds/);
    await rejects(mcp.runPipeline({ name: "chain", input: 5 }), /input must be a string/);
    await rejects(mcp.runPipeline({ name: "broken" }), /not valid JSON/);
    const stopped = await mcp.runPipeline({ name: "chain", input: "go", max_model_calls: 1, max_duration_seconds: 60, wait: true });
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.stopped_by, "budget");
    assert.equal(stopped.error, "Run stopped: it reached its model-call limit.");
    assert.equal(stopped.model_calls, 1);
    assert.deepEqual(stopped.budget, { max_model_calls: 1, max_duration_seconds: 60 });
  });

  test("mcp stop_run stops a running run and get_run reports progress", async () => {
    const { dir } = folder();
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const hanging: Complete = (_model, _messages, _tokens, signal) => new Promise((_, reject) => {
      started();
      signal.addEventListener("abort", () => reject(new PipelineError("cancelled")), { once: true });
    });
    const mcp = handlers(dir, hanging);
    const run = await mcp.runPipeline({ name: "chain", input: "go" });
    assert.equal(run.status, "running");
    await begun;
    const progress = await mcp.getRun({ run_id: run.run_id });
    assert.equal(progress.status, "running");
    assert.ok(progress.recent_events.some((event) => event.type === "node-start" && event.block === "Step 1"));
    const stopped = await mcp.stopRun({ run_id: run.run_id });
    assert.equal(stopped.stop_requested, true);
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.stopped_by, "user");
    assert.equal((await mcp.stopRun({ run_id: run.run_id })).stop_requested, false);
    await rejects(mcp.getRun({ run_id: "not-a-run" }), /run_id must be/);
    await rejects(mcp.getRun({ run_id: "00000000-0000-4000-8000-000000000000" }), /Unknown run_id/);
  });

  test("mcp wait is bounded and shutdown stops running runs", async () => {
    const { dir } = folder();
    const hanging: Complete = (_model, _messages, _tokens, signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new PipelineError("cancelled")), { once: true });
    });
    const mcp = handlers(dir, hanging, {}, { maxWaitMs: 20 });
    const result = await mcp.runPipeline({ name: "chain", input: "go", wait: true });
    assert.equal(result.status, "running");
    assert.match(String((result as { note?: string }).note), /Poll get_run/);
    await mcp.shutdown();
    assert.equal((await mcp.getRun({ run_id: result.run_id })).status, "stopped");
  });

  test("mcp refuses Agent blocks unless WHITTLE_ALLOW_AGENT_TOOLS is set", async () => {
    const { dir } = folder();
    const agent = chainGraph("writer", 1);
    agent.nodes[1] = { ...agent.nodes[1], type: "agent", prompt: "Use the folder." };
    writeFileSync(path.join(dir, "agent.whittle.json"), pipelineText("Agent", agent));
    await rejects(handlers(dir).runPipeline({ name: "agent", input: "x" }), /WHITTLE_ALLOW_AGENT_TOOLS/);
    const tools = { specs: [{ name: "noop", description: "Does nothing.", parameters: { type: "object", properties: {} } }], execute: async () => "unused" };
    const mcp = createMcpHandlers({ dir, env: {}, complete: echoComplete(), customHttp: noHttp, config: { ...config, agentTools: true }, agentTools: async () => tools });
    const result = await mcp.runPipeline({ name: "agent", input: "x", wait: true });
    assert.equal(result.status, "completed");
    assert.equal(result.output, "x+");
  });
}
