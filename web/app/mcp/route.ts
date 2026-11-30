import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { authorize, configuredToken } from "../../lib/server/auth";
import { agentHub } from "../../lib/server/hub";
import { ensureScheduler } from "../../lib/server/schedules";
import { registerWhittleTools } from "../../cli/mcp/tools";
import packageJson from "../../package.json";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Network MCP endpoint (Streamable HTTP, stateless). Agents on other machines connect here with
 * `Authorization: Bearer <WHITTLE_ACCESS_TOKEN>`. proxy.ts already enforces the token; it is checked again
 * here so the endpoint stays closed even if the proxy matcher changes.
 */
async function handle(request: Request): Promise<Response> {
  const decision = await authorize({ path: "/mcp", authorization: request.headers.get("authorization"), token: configuredToken(process.env) });
  if (decision.action !== "allow") {
    const status = decision.action === "unauthorized" ? 401 : 503;
    return Response.json({ error: "message" in decision ? decision.message : "Not allowed." }, { status, headers: { "Cache-Control": "no-store" } });
  }
  ensureScheduler();
  let hub;
  try { hub = await agentHub(); }
  catch { return Response.json({ error: "The pipelines folder on the server is not available." }, { status: 503, headers: { "Cache-Control": "no-store" } }); }
  const server = new McpServer({ name: "whittle", version: packageJson.version });
  registerWhittleTools(server, hub.handlers, hub.config);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
