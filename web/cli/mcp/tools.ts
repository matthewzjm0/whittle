// MCP tool declarations shared by the stdio server (cli/mcp/server.ts) and the network endpoint
// (app/mcp/route.ts). Behaviour lives in handlers.ts; this file only maps it onto MCP tools.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { LIMITS } from "../../lib/pipeline/limits";
import { McpToolError } from "./handlers";
import type { McpConfig, McpHandlers } from "./handlers";

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

async function respond(work: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await work(), null, 2) }] };
  } catch (error) {
    const message = error instanceof McpToolError ? error.message : "The request failed.";
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

export function registerWhittleTools(server: McpServer, handlers: McpHandlers, config: McpConfig): void {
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
    description: `Start a pipeline run and return its run_id. Model calls cost money: when caps are omitted the run is limited to ${config.defaultMaxModelCalls} model calls and ${Math.round(config.defaultMaxDurationMs / 60_000)} minutes${config.defaultMaxCostUsd === undefined ? "" : ` and $${config.defaultMaxCostUsd}`}; these are also the most a caller can ask for (larger caps are lowered to them). Only set max_cost_usd when every model in the pipeline reports cost or has prices; otherwise the run stops at its first model call. With wait=true the call blocks up to ${Math.round(config.maxWaitMs / 1000)} seconds and returns the output if the run finished; otherwise poll get_run.`,
    inputSchema: {
      name: nameField,
      input: z.string().max(LIMITS.inputChars).optional().describe("Pipeline input. Defaults to the input saved in the pipeline file."),
      max_cost_usd: z.number().positive().optional().describe("Stop once the run has cost this much (needs models that report cost or have prices)."),
      max_model_calls: z.number().int().min(1).max(LIMITS.pipelineModelCalls).optional().describe("Stop before making more than this many model calls."),
      max_duration_seconds: z.number().min(1).optional().describe("Stop the run after this many seconds."),
      wait: z.boolean().optional().describe("Wait (bounded) for the run to finish and return its output."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, (args, extra) => {
    // While wait=true blocks, report progress so clients that reset their request timeout on progress keep waiting.
    const token = extra?._meta?.progressToken;
    const onWaitProgress = token === undefined ? undefined : (elapsedMs: number) => extra.sendNotification({
      method: "notifications/progress",
      params: { progressToken: token, progress: Math.round(elapsedMs / 1000), message: "The run is still going." },
    });
    return respond(() => handlers.runPipeline(args, onWaitProgress ? { onWaitProgress } : {}));
  });

  server.registerTool("save_pipeline", {
    title: "Save pipeline",
    description: "Save a pipeline into the pipelines folder so it can be listed and run. content is a .whittle.json file or shared pipeline text (Markdown with a whittle-pipeline block, as produced by Whittle's Copy as text or get_pipeline). API keys are never stored. Refuses to replace an existing file unless overwrite is true.",
    inputSchema: {
      content: z.string().min(1).describe("Pipeline JSON (format \"whittle.pipeline\", version 1) or shared pipeline Markdown."),
      file_name: z.string().max(200).optional().describe("File name to save as (default: from the pipeline name)."),
      overwrite: z.boolean().optional().describe("Replace an existing file with the same name."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  }, (args) => respond(() => handlers.savePipeline(args)));

  server.registerTool("get_pipeline", {
    title: "Get pipeline",
    description: "Return a saved pipeline as shareable Markdown (readable steps, instructions, wiring and required models, plus the importable data block) or as raw JSON, for reading, editing or sharing.",
    inputSchema: { name: nameField, format: z.enum(["markdown", "json"]).optional().describe("markdown (default) or json") },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, (args) => respond(() => handlers.getPipeline(args)));

  server.registerTool("plan_pipeline", {
    title: "Plan pipeline for Claude",
    description: "Return a pipeline as an ordered step list for running it with Claude Code's own subagents on the user's Claude plan (no API keys, no model calls here). Each step has its kind, inputs, instructions, next steps and a claude_model (opus, sonnet or haiku); non-Anthropic models are swapped (Haiku for workers, Sonnet otherwise) and listed in swaps. Use only when the user asks to run a pipeline with Claude.",
    inputSchema: { name: nameField },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, (args) => respond(() => handlers.planPipelineForClaude(args)));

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

}
