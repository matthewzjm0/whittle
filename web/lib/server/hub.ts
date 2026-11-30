// Server-side home of the agent-facing pipeline library: the folder of .whittle.json files that the network
// MCP endpoint and the web app's "Publish to agents" share. Server-only; never import from client code.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createComplete, executeCustomHttp } from "../pipeline/provider";
import { runManager } from "../pipeline/http";
import { createMcpHandlers, mcpConfigFromEnv } from "../../cli/mcp/handlers";
import type { McpConfig, McpHandlers } from "../../cli/mcp/handlers";
import { createAgentTools } from "../../cli/engine";

/** WHITTLE_PIPELINES_DIR, else ~/.whittle/pipelines (the same default as the stdio MCP server). */
export function pipelinesDirectory(env = process.env): string {
  const configured = env.WHITTLE_PIPELINES_DIR;
  return configured && configured.trim() ? path.resolve(/*turbopackIgnore: true*/ configured) : path.join(/*turbopackIgnore: true*/ os.homedir(), ".whittle", "pipelines");
}

type Hub = { dir: string; config: McpConfig; handlers: McpHandlers };
const HUB_KEY = Symbol.for("whittle.agentHub");

/**
 * One set of handlers per server process, sharing the web app's RunManager so runs started by agents show in
 * the Runs tab, persist to run history and count against the same concurrency limit. Keys for those runs come
 * from the server's environment (for example /etc/whittle/whittle.env), never from the pipeline files.
 */
export async function agentHub(): Promise<Hub> {
  const holder = globalThis as unknown as Record<symbol, Promise<Hub> | undefined>;
  holder[HUB_KEY] ??= (async () => {
    const env = process.env;
    const dir = pipelinesDirectory(env);
    await fs.mkdir(dir, { recursive: true });
    const config = mcpConfigFromEnv(env);
    const workspace = env.PIPELINE_WORKSPACE && env.PIPELINE_WORKSPACE.trim() ? path.resolve(/*turbopackIgnore: true*/ env.PIPELINE_WORKSPACE) : path.join(/*turbopackIgnore: true*/ dir, ".pipeline-workspace");
    const handlers = createMcpHandlers({
      dir, env, config, complete: createComplete(), customHttp: executeCustomHttp, manager: runManager(),
      ...(config.agentTools ? { agentTools: () => createAgentTools(workspace) } : {}),
    });
    return { dir, config, handlers };
  })();
  try {
    return await holder[HUB_KEY]!;
  } catch (error) {
    holder[HUB_KEY] = undefined;
    throw error;
  }
}
