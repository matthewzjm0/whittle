// Stdio transport wiring for the Whittle MCP server. All behaviour lives in handlers.ts; this file
// only declares the tools, maps handler results to MCP content, and manages process lifetime.
// Stdout carries the protocol, so diagnostics go to stderr only.
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createComplete, executeCustomHttp } from "../../lib/pipeline/provider";
import { LIMITS } from "../../lib/pipeline/limits";
import { UsageError } from "../args";
import { createAgentTools } from "../engine";
import { createMcpHandlers, mcpConfigFromEnv, McpToolError } from "./handlers";

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

async function respond(work: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await work(), null, 2) }] };
  } catch (error) {
    const message = error instanceof McpToolError ? error.message : "The request failed.";
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

export async function startMcpServer(options: { dir?: string; version: string }): Promise<void> {
  const env = process.env;
  const configured = options.dir ?? env.WHITTLE_PIPELINES_DIR;
  if (!configured || !configured.trim()) throw new UsageError("Set WHITTLE_PIPELINES_DIR or pass --dir with the folder of .whittle.json files.");
  const dir = path.resolve(configured);
  const config = mcpConfigFromEnv(env);
  const workspace = env.PIPELINE_WORKSPACE && env.PIPELINE_WORKSPACE.trim()
    ? path.resolve(env.PIPELINE_WORKSPACE) : path.join(dir, ".pipeline-workspace");

  const handlers = createMcpHandlers({
    dir, env, config,
    complete: createComplete(),
    customHttp: executeCustomHttp,
    ...(config.agentTools ? { agentTools: () => createAgentTools(workspace) } : {}),
  });

  const server = new McpServer({ name: "whittle", version: options.version });
  const nameField = z.string().min(1).max(255).describe("Pipeline file name from list_pipelines (the .whittle.json suffix is optional) or its unique display name.");
  const runIdField = z.string().describe("Run ID returned by run_pipeline.");

  server.registerTool("list_pipelines", {
    title: "List pipelines",
    description: "List the Whittle pipelines in the configured folder with block counts, models used and whether API keys are available.",
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, () => respond(() => handlers.listPipelines()));

  server.registerTool("validate_pipeline", {
    title: "Validate pipeline",
    description: "Check that a pipeline can run (graph rules, missing API keys, agent tool needs) without making any model calls.",
    inputSchema: { name: nameField },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, (args) => respond(() => handlers.validatePipeline(args)));

  server.registerTool("run_pipeline", {
    title: "Run pipeline",
    description: `Start a pipeline run and return its run_id. Model calls cost money: when caps are omitted the run is limited to ${config.defaultMaxModelCalls} model calls and ${Math.round(config.defaultMaxDurationMs / 60_000)} minutes${config.defaultMaxCostUsd === undefined ? "" : ` and $${config.defaultMaxCostUsd}`}. With wait=true the call blocks up to ${Math.round(config.maxWaitMs / 1000)} seconds and returns the output if the run finished; otherwise poll get_run.`,
    inputSchema: {
      name: nameField,
      input: z.string().max(LIMITS.inputChars).optional().describe("Pipeline input. Defaults to the input saved in the pipeline file."),
      max_cost_usd: z.number().positive().optional().describe("Stop once the run has cost this much (needs models that report cost or have prices)."),
      max_model_calls: z.number().int().min(1).max(LIMITS.pipelineModelCalls).optional().describe("Stop before making more than this many model calls."),
      max_duration_seconds: z.number().min(1).optional().describe("Stop the run after this many seconds."),
      wait: z.boolean().optional().describe("Wait (bounded) for the run to finish and return its output."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, (args) => respond(() => handlers.runPipeline(args)));

  server.registerTool("get_run", {
    title: "Get run",
    description: "Status (running, completed, failed, stopped), output, error, cost, model calls, elapsed time and recent events of a run.",
    inputSchema: { run_id: runIdField },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, (args) => respond(() => handlers.getRun(args)));

  server.registerTool("stop_run", {
    title: "Stop run",
    description: "Stop a running pipeline run. No further model calls are made.",
    inputSchema: { run_id: runIdField },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (args) => respond(() => handlers.stopRun(args)));

  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    await handlers.shutdown().catch(() => {});
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", () => { void close(); });
  process.on("SIGTERM", () => { void close(); });
  process.stdin.on("end", () => { void close(); });

  await server.connect(new StdioServerTransport());
  process.stderr.write(`whittle MCP server ready (pipelines: ${dir}; agent tools ${config.agentTools ? "on" : "off"})\n`);
}
