// Stdio transport wiring for the Whittle MCP server. All behaviour lives in handlers.ts; this file
// only declares the tools, maps handler results to MCP content, and manages process lifetime.
// Stdout carries the protocol, so diagnostics go to stderr only.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createComplete, executeCustomHttp } from "../../lib/pipeline/provider";
import { UsageError } from "../args";
import { createAgentTools } from "../engine";
import { createMcpHandlers, mcpConfigFromEnv } from "./handlers";
import { registerWhittleTools } from "./tools";

export async function startMcpServer(options: { dir?: string; version: string }): Promise<void> {
  const env = process.env;
  const configured = options.dir ?? env.WHITTLE_PIPELINES_DIR;
  // Default folder so the server works straight after a plugin install: ~/.whittle/pipelines.
  const dir = configured && configured.trim() ? path.resolve(configured) : path.join(os.homedir(), ".whittle", "pipelines");
  await fs.mkdir(dir, { recursive: true }).catch(() => { throw new UsageError(`Cannot create the pipelines folder ${dir}.`); });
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
  registerWhittleTools(server, handlers, config);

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
