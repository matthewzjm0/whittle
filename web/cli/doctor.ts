// `whittle doctor`: checks this machine's Whittle setup and explains problems in plain words. Read-only: it never
// prints a key's value, and the only network requests are to this machine's Whittle service and the configured
// SearXNG (skipped with --offline). Written against injected I/O so tests can drive it.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultRunDurationMs, DEFAULT_RUN_MAX_DURATION_MS } from "../lib/pipeline/budget";
import { loadPipelineFile, validatePipeline } from "./engine";
import { HOST_KEY_VARS, FALLBACK_KEY_VAR, type Env } from "./keys";
import { mcpConfigFromEnv, PIPELINE_SUFFIX } from "./mcp/handlers";
import { truthy } from "./commands";

export type CheckStatus = "ok" | "warn" | "fail" | "info";
export type Check = { status: CheckStatus; title: string; detail?: string };

export type DoctorDeps = {
  env: Env;
  /** Settings file loaded on top of the environment (the mini PC's /etc/whittle/whittle.env), if any. */
  envFile?: { path: string; text: string };
  nodeVersion: string;
  offline: boolean;
  /** Fetch with a short timeout; resolves to the HTTP status, or rejects when unreachable. */
  probe: (url: string) => Promise<number>;
  home?: string;
};

export const SERVER_ENV_FILE = "/etc/whittle/whittle.env";

/**
 * Parses a systemd EnvironmentFile: KEY=VALUE lines, # comments only at the start of a line. Values are taken as
 * written, so an inline comment becomes part of the value (doctor warns about that).
 */
export function parseEnvFile(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match || line.trimStart().startsWith("#")) continue;
    values[match[1]] = match[2].trim().replace(/^"(.*)"$/, "$1");
  }
  return values;
}

const isLoopbackUrl = (url: string) => {
  try { const host = new URL(url).hostname.replace(/^\[|\]$/g, ""); return host === "localhost" || host === "::1" || /^127\./.test(host); }
  catch { return false; }
};

export async function runDoctor(deps: DoctorDeps): Promise<Check[]> {
  const fileValues = deps.envFile ? parseEnvFile(deps.envFile.text) : {};
  const env: Env = { ...deps.env, ...fileValues };
  const checks: Check[] = [];
  const add = (status: CheckStatus, title: string, detail?: string) => checks.push({ status, title, ...(detail ? { detail } : {}) });

  // Node.js
  const major = Number(deps.nodeVersion.replace(/^v/, "").split(".")[0]);
  if (major >= 20) add("ok", `Node.js ${deps.nodeVersion}`);
  else add("fail", `Node.js ${deps.nodeVersion} is too old`, "Install Node.js 20 or newer (22 recommended).");

  if (deps.envFile) add("info", `Read settings from ${deps.envFile.path}`);

  // Inline comments in the settings file silently keep switches off (systemd keeps them as part of the value).
  for (const [name, value] of Object.entries(fileValues)) {
    if (/\s#/.test(value)) add("warn", `${name} has a comment after its value`, `The value is read as "${value.slice(0, 60)}", so it will not work. Move the comment to its own line starting with #.`);
  }

  // Mode
  const token = env.WHITTLE_ACCESS_TOKEN?.trim();
  if (!token) add("info", "Local mode (no WHITTLE_ACCESS_TOKEN)", "The web app is for this machine only and the network MCP endpoint is off. Set WHITTLE_ACCESS_TOKEN for server mode.");
  else if (token.length < 16) add("fail", "WHITTLE_ACCESS_TOKEN is too short", "Use at least 16 random characters, for example the output of: openssl rand -hex 24");
  else add("ok", "Server mode: access token set");

  // The running service (server mode), on this machine.
  if (token && !deps.offline) {
    const port = /^\d+$/.test(env.PORT ?? "") ? env.PORT! : "3000";
    try {
      const status = await deps.probe(`http://127.0.0.1:${port}/login`);
      if (status >= 200 && status < 400) add("ok", `Whittle is answering on port ${port}`);
      else add("warn", `Whittle on port ${port} answered with HTTP ${status}`, "Check the logs: journalctl -u whittle -f");
    } catch {
      add("fail", `Nothing is answering on port ${port}`, "Start or restart the service: systemctl restart whittle (logs: journalctl -u whittle -f).");
    }
  }

  // Model keys (names only, never values)
  const keyNames = [...new Set(HOST_KEY_VARS.map(([, variable]) => variable)), FALLBACK_KEY_VAR];
  const present = keyNames.filter((name) => env[name]?.trim());
  const bad = present.filter((name) => !/^[\x21-\x7e]+$/.test(env[name]!.trim()));
  for (const name of bad) add("fail", `${name} contains spaces or unusual characters`, "Paste the key again without quotes, spaces or line breaks.");
  if (present.length) add("ok", `Model keys found: ${present.join(", ")}`, "Used by agent (MCP), CLI and scheduled runs. The web app sends keys from the browser.");
  else add("warn", "No model keys in the environment", `Agent, CLI and scheduled runs need one, for example OPENROUTER_API_KEY${deps.envFile ? ` in ${deps.envFile.path}` : ""}. Restart afterwards.`);

  // Pipelines folder and the pipelines in it
  const configured = env.WHITTLE_PIPELINES_DIR?.trim();
  const dir = configured ? path.resolve(configured) : path.join(deps.home ?? os.homedir(), ".whittle", "pipelines");
  let files: string[] | undefined;
  try {
    files = (await fs.readdir(dir)).filter((name) => name.endsWith(PIPELINE_SUFFIX) && !name.startsWith(".")).sort();
  } catch {
    add("warn", `Pipelines folder not found: ${dir}`, "It is created when the MCP server first starts. Publish to agents (web app) or save_pipeline put pipelines there.");
  }
  if (files) {
    if (!files.length) add("info", `Pipelines folder is empty: ${dir}`, "Use Publish to agents in the web app, or ask your agent to save a shared pipeline.");
    else add("ok", `${files.length} pipeline${files.length === 1 ? "" : "s"} in ${dir}`);
    const agentTools = truthy(env.WHITTLE_ALLOW_AGENT_TOOLS);
    for (const file of files.slice(0, 50)) {
      try {
        const report = validatePipeline(await loadPipelineFile(path.join(dir, file)), env, { agentToolsEnabled: agentTools });
        if (!report.ok) add("fail", `${file}: not valid`, report.errors.join(" "));
        else if (!report.keysAvailable) add("warn", `${file}: missing keys`, report.warnings.filter((warning) => /key/i.test(warning)).join(" ") || "Some models have no key in the environment.");
      } catch (error) {
        add("fail", `${file}: cannot be read`, error instanceof Error ? error.message : undefined);
      }
    }
  }

  // Web research
  const provider = env.WHITTLE_SEARCH_PROVIDER?.trim().toLowerCase();
  const loopback = env.PIPELINE_ALLOW_LOOPBACK === "true";
  if (!provider) add("info", "No server search service (WHITTLE_SEARCH_PROVIDER)", "Model blocks only research the web when a browser picks a search service in Settings. For agent and scheduled runs, set one here (install.sh --with-searxng does it).");
  else if (provider === "searxng") {
    const url = env.WHITTLE_SEARXNG_URL?.trim();
    if (!url) add("fail", "WHITTLE_SEARCH_PROVIDER is searxng but WHITTLE_SEARXNG_URL is empty", "Set it, for example WHITTLE_SEARXNG_URL=http://127.0.0.1:8888");
    else {
      if (isLoopbackUrl(url) && !loopback) add("fail", `SearXNG is on this machine (${url}) but PIPELINE_ALLOW_LOOPBACK is not true`, "Set PIPELINE_ALLOW_LOOPBACK=true (on its own line), then restart.");
      if (!deps.offline) {
        const search = `${url.replace(/\/+$/, "")}/search?q=whittle&format=json`;
        try {
          const status = await deps.probe(search);
          if (status === 200) add("ok", `SearXNG answers with JSON at ${url}`);
          else if (status === 403) add("fail", `SearXNG at ${url} refused JSON (HTTP 403)`, "Enable the json format under search.formats in its settings.yml, then restart searxng.");
          else add("warn", `SearXNG at ${url} answered with HTTP ${status}`, "Check it in a browser and its logs: journalctl -u searxng -f");
        } catch {
          add("fail", `SearXNG is not reachable at ${url}`, "Is it running? systemctl status searxng (logs: journalctl -u searxng -f).");
        }
      }
    }
  } else if (provider === "brave") {
    if (env.WHITTLE_BRAVE_KEY?.trim()) add("ok", "Brave Search key set (WHITTLE_BRAVE_KEY)");
    else add("fail", "WHITTLE_SEARCH_PROVIDER is brave but WHITTLE_BRAVE_KEY is empty", "Add your Brave Search API key, then restart.");
  } else add("fail", `WHITTLE_SEARCH_PROVIDER is "${provider}"`, "Use searxng or brave.");

  // Opt-in switches
  if (loopback) add("warn", "PIPELINE_ALLOW_LOOPBACK is on", "Pipelines can reach services on this machine (needed for a local SearXNG or model server). Fine on a machine that runs only Whittle; avoid it if other private services listen locally.");
  if (truthy(env.WHITTLE_ALLOW_AGENT_TOOLS)) add("info", "File tools are on for agent-started runs", `Workspace: ${env.PIPELINE_WORKSPACE?.trim() || ".pipeline-workspace in the start directory"}.`);
  if (env.PIPELINE_ALLOW_COMMANDS === "true") add("warn", "run_command is on", "Blocks with file tools can run shell commands as the server user. This is not a sandbox.");

  // Limits
  try {
    const config = mcpConfigFromEnv(env);
    add("ok", `Agent run limits: ${config.defaultMaxModelCalls} model calls, ${Math.round(config.defaultMaxDurationMs / 60_000)} minutes${config.defaultMaxCostUsd === undefined ? "" : `, $${config.defaultMaxCostUsd}`}`);
  } catch (error) {
    add("fail", "An agent limit setting is invalid", error instanceof Error ? error.message : undefined);
  }
  const runTime = env.WHITTLE_RUN_MAX_TIME?.trim();
  if (runTime && !/^(off|none|0|(\d+[smhd])+)$/i.test(runTime)) {
    add("warn", `WHITTLE_RUN_MAX_TIME "${runTime}" is not understood`, `The ${DEFAULT_RUN_MAX_DURATION_MS / 3_600_000}-hour default is used. Use forms like 90m, 2h or 1h30m, or off.`);
  } else if (defaultRunDurationMs(env) === undefined) add("info", "Web app runs have no default time limit (WHITTLE_RUN_MAX_TIME=off)");

  return checks;
}

const SYMBOL: Record<CheckStatus, string> = { ok: "✓", warn: "!", fail: "✗", info: "·" };

export function formatChecks(checks: Check[]): string {
  const lines = checks.map((check) => `${SYMBOL[check.status]} ${check.title}${check.detail ? `\n    ${check.detail}` : ""}`);
  const failed = checks.filter((check) => check.status === "fail").length;
  const warned = checks.filter((check) => check.status === "warn").length;
  const summary = failed ? `${failed} problem${failed === 1 ? "" : "s"} to fix${warned ? `, ${warned} warning${warned === 1 ? "" : "s"}` : ""}.`
    : warned ? `No problems; ${warned} warning${warned === 1 ? "" : "s"} to read.` : "Everything looks good.";
  return `Whittle setup check\n\n${lines.join("\n")}\n\n${summary}\n`;
}
