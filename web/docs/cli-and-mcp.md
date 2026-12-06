# Headless CLI and MCP server

Pipelines exported from the builder as `.whittle.json` files (pipeline menu, **Export**) can run without the browser:

- **`whittle run`** runs one pipeline from a terminal, a script or a scheduled job.
- **`whittle mcp`** starts a local MCP server on stdio. An MCP client (for example Claude Code or Claude Desktop) can then list, validate, run and stop the pipelines in one folder.

Both use the same runner, validation, provider network protections and per-run budgets as the web app. Neither reads API keys from the pipeline file. Exported files never contain keys anyway. Keys come from environment variables only.

## Build

From the `web/` folder:

```bash
npm ci
npm run cli:build                     # compiles to .whittle-cli/
node .whittle-cli/cli/whittle.js --help
```

`npm run whittle -- <args>` also works, but npm prints its own banner to stdout. Use `npm run -s whittle -- <args>` or call `node .whittle-cli/cli/whittle.js` directly when you pipe the output.

## `whittle run`

```bash
whittle run <file.whittle.json> [options]
```

| Option | Meaning |
| --- | --- |
| `--input TEXT` | Pipeline input. |
| `--input-file PATH` | Read the input from a file. `-` reads stdin. |
| *(neither)* | Piped stdin if there is any, otherwise the input saved in the file. |
| `--max-cost USD` | Stop once the run has cost this much. Needs models that report cost or have per-token prices. If a model reports neither, the run stops. |
| `--max-calls N` | Stop before making more than N model calls (1 to 256). |
| `--max-time DURATION` | Stop after this long: `90s`, `30m`, `2h`, `1h30m`, `1d`. A bare number means seconds. 1s to 7d. |
| `--max-output-tokens N` | Output token cap for each model call. Default: 4096, or half the smallest context window if that is lower (the same rule as the builder's automatic setting). |
| `--json` | Stream NDJSON to stdout instead of the final output: one runner event per line (`node-start`, `node-complete`, `node-iteration`, `worker-input`, then `complete` or `error`), followed by a `summary` line with status, cost, model calls and elapsed time. |
| `--allow-agent-tools` | Give blocks that use file tools (Agent blocks, and Model blocks with `tools.files`) the workspace file tools. Off by default. |
| `--workspace DIR` | Agent workspace folder (requires `--allow-agent-tools`). Default: `PIPELINE_WORKSPACE`, else `./.pipeline-workspace`. |

Without `--json`, the final output goes to stdout. Progress lines, warnings and a closing summary go to stderr. That lets you redirect the result:

```bash
echo "Quarterly notes ..." | whittle run summarize.whittle.json --max-calls 20 --max-time 10m > summary.md
```

Press **Ctrl+C** once to stop the run cleanly: no further model calls are made. Press it again to quit at once.

Exit codes:

| Code | Meaning |
| --- | --- |
| 0 | Completed |
| 1 | Failed (invalid file or graph, provider error, missing agent tools, ...) |
| 2 | Usage error (bad arguments) |
| 3 | Stopped by a budget cap (`--max-cost`, `--max-calls` or `--max-time`) |
| 130 | Interrupted with Ctrl+C or stopped with SIGTERM |

When a cap stops the run, the message names the cap, for example `Run stopped: it reached its model-call limit.`

## `whittle validate`

```bash
whittle validate <file.whittle.json> [--json]
```

This checks the file and applies the graph rules a run applies. It also reports which models have a key available. It makes no model calls and no network requests. Exit code 0 means the pipeline can run. Missing keys are listed as warnings and do not change the exit code. Exit code 1 means the file or graph is invalid. `--json` prints a machine-readable report that names environment variables but never shows their values.

## `whittle doctor`

Checks this machine's setup and explains anything wrong in plain words: Node.js version, local or server mode and the access token, whether the Whittle service answers (server mode), which model keys are set (names only, never values), the pipelines folder and every pipeline in it (invalid files, missing keys), the search service (including whether SearXNG answers with JSON), the opt-in switches, and the agent and run limits. It also warns when a settings line has a comment after its value, which silently keeps that setting off.

```bash
whittle doctor
```

On a mini PC it reads `/etc/whittle/whittle.env` automatically, so run it as root there:

```bash
node /opt/whittle/integrations/claude-code/dist/whittle.cjs doctor
```

`--env-file PATH` reads another settings file, `--offline` skips the network checks, and `--json` prints the checks as JSON. It exits with 1 when something must be fixed.

## API keys

Keys are read from the environment at run time. They are never read from the file or from command-line arguments, and they are never printed. For each model the first variable that is set wins:

1. `WHITTLE_KEY_<MODEL_ID>`: the model's ID from the file, upper-cased, with every character other than A-Z and 0-9 replaced by `_`. For example, model ID `my-writer.v2` reads `WHITTLE_KEY_MY_WRITER_V2`.
2. A variable for the endpoint's host:
   - `OPENROUTER_API_KEY` for `openrouter.ai`
   - `OPENAI_API_KEY` for `api.openai.com`
   - `DEEPSEEK_API_KEY` for `api.deepseek.com`
   - `ANTHROPIC_API_KEY` for `api.anthropic.com`
   - `GEMINI_API_KEY`, then `GOOGLE_API_KEY`, for `generativelanguage.googleapis.com`
3. `WHITTLE_API_KEY` as a catch-all.

The generic variables (`WHITTLE_KEY_<MODEL_ID>` and `WHITTLE_API_KEY`) are only sent to the well-known hosts above and to hostnames you list in `WHITTLE_KEY_HOSTS` (comma-separated, subdomains included), for example `WHITTLE_KEY_HOSTS=gateway.example.com`. A local model server that needs a key also has to be listed: `WHITTLE_KEY_HOSTS=localhost` covers every endpoint on this machine (any program listening on a local port could otherwise collect them). Local servers that need no key work without it. A pipeline file chooses its own model IDs and endpoints, so this stops an untrusted file from pointing a model at its own server to collect your keys. Host variables such as `OPENROUTER_API_KEY` only ever go to their own host.

`whittle validate` shows the variables it checks for each model and the one it would use. Models on `localhost` or `127.x.x.x` may run without a key.

HTTP custom blocks read `WHITTLE_BLOCK_KEY_<BLOCK_ID>` (same naming rule), and only use it when `WHITTLE_BLOCK_KEY_<BLOCK_ID>_HOST` names the exact hostname the block calls (for example `WHITTLE_BLOCK_KEY_CRM_API_HOST=api.example.com`); otherwise the key is not sent and `validate` says why. A pipeline file chooses its own block ids and URLs, so this stops a rewritten file from pointing a block at a server that collects the key. The key is sent in the block's configured auth header. Web search blocks using Brave Search read the same variable and send it only to `api.search.brave.com` as `X-Subscription-Token`; without it the block fails with a clear error. SearXNG search and Fetch page blocks take no key.

Treat `WHITTLE_API_KEY` with care: it goes to every allowed endpoint that has no more specific variable. Prefer per-model or per-host variables when a pipeline mixes providers.

When `whittle run` is started by another program (cron, CI, a process spawner) with a stdin pipe that never closes, pass `--input` or `--input-file` so it does not wait for stdin.

## Other environment variables

| Variable | Effect |
| --- | --- |
| `WHITTLE_KEY_HOSTS` | Comma-separated extra hostnames allowed to receive `WHITTLE_KEY_<MODEL_ID>` and `WHITTLE_API_KEY`. |
| `PIPELINE_ALLOW_LOOPBACK=true` | Allow model, HTTP block, Fetch page and SearXNG endpoints on this machine (`localhost`, `127.0.0.1`, `::1`), the same switch as the web server. Off by default. LAN addresses stay blocked. |
| `PIPELINE_WORKSPACE` | Default agent workspace folder. |
| `PIPELINE_ALLOW_COMMANDS=true` | Also give agents `run_command` (only together with agent tools). This is **not a sandbox**: commands run with your user's permissions. |
| `WHITTLE_ALLOW_AGENT_TOOLS=true` | Enable agent file tools without the flag (CLI) and for the MCP server. Needed by Agent blocks and by Model blocks with `"tools": { "files": true }`. |
| `WHITTLE_SEARCH_PROVIDER` | `searxng` or `brave`: turns on the built-in `web_search` / `fetch_page` tools for Model blocks (CLI, MCP server, and the web server when the browser sends no setting). Unset means web tools are off. |
| `WHITTLE_SEARXNG_URL` | SearXNG address for `searxng`, for example `http://127.0.0.1:8888` (loopback needs `PIPELINE_ALLOW_LOOPBACK=true`). The instance must allow `format=json`. |
| `WHITTLE_BRAVE_KEY` | Brave Search API key for `brave`. Read only from the environment; never written to pipelines, run history or output. |

## MCP server

```bash
WHITTLE_PIPELINES_DIR=/path/to/pipelines whittle mcp
# or
whittle mcp --dir /path/to/pipelines
```

The server speaks MCP over stdio and is meant to be launched by a local MCP client. It serves the `*.whittle.json` files directly inside that folder.

### Tools

| Tool | Arguments | Result |
| --- | --- | --- |
| `list_pipelines` | none | One entry per file: name, description, example input, file name, validity, block counts, models used (name, model ID, host, whether a key is available), `keys_available` and `cost_limit_supported` (every model has prices or reports its cost, so a `max_cost_usd` cap can work). |
| `validate_pipeline` | `name` | The same as `whittle validate`: errors and warnings. No model calls. |
| `run_pipeline` | `name`, `input?`, `max_cost_usd?`, `max_model_calls?`, `max_duration_seconds?`, `wait?` | Starts a run in the server process and returns its `run_id` and status. With `wait: true` it waits up to the wait timeout and returns the output if the run finished. If not, poll `get_run`. `input` defaults to the input saved in the file. |
| `get_run` | `run_id` | `status` (`running`, `completed`, `failed` or `stopped`, with `stopped_by: "budget"` or `"user"`), output, error, `cost_usd` (null when unknown), `model_calls`, `elapsed_seconds`, the budget in force and the last 20 events (outputs clipped). |
| `stop_run` | `run_id` | Stops a running run and returns its final state (after at most about 10 seconds; a provider call still in flight may finish in the background). |
| `save_pipeline` | `content`, `file_name?`, `overwrite?` | Stores a pipeline from JSON or shared "Copy as text" Markdown in the pipelines folder. Never stores keys; refuses to replace a file unless `overwrite: true`. |
| `get_pipeline` | `name`, `format?` | Returns a pipeline as shareable Markdown (default) or JSON. |

`name` is a file name from `list_pipelines`. The `.whittle.json` suffix is optional. A pipeline's display name also works when no other file has the same name.

**Caps.** If the caller does not set a cap, a run gets at most **50 model calls** and **30 minutes**. These values are also ceilings: a caller may ask for lower caps but never higher ones. Change them with the environment variables below (up to the runner's hard limits: 256 model calls, 7 days, $10,000).

| Variable | Default |
| --- | --- |
| `WHITTLE_PIPELINES_DIR` | `~/.whittle/pipelines` (or `--dir`) |
| `WHITTLE_MCP_MAX_CALLS` | `50` |
| `WHITTLE_MCP_MAX_TIME` | `30m` |
| `WHITTLE_MCP_MAX_COST` | none (set a USD amount to cap cost by default; models without cost data are then stopped) |
| `WHITTLE_MCP_WAIT_TIMEOUT` | `45s` (longest a `wait: true` call blocks; at most `30m`). Kept under the 60-second tool timeout many clients use; progress notifications are sent every 10 seconds while waiting. |
| `WHITTLE_ALLOW_AGENT_TOOLS` | off |
| `WHITTLE_SEARCH_PROVIDER` (+ `WHITTLE_SEARXNG_URL` / `WHITTLE_BRAVE_KEY`) | off (no web tools) |

`validate_pipeline` and `list_pipelines` report `agent_blocks` (blocks that use file tools: Agent blocks and Model blocks with `tools.files`) and `web_tool_blocks` (Model blocks that get web tools with the configured provider). `whittle validate` warns when `WHITTLE_SEARCH_PROVIDER` is set but incomplete.

The server holds runs in memory only. They disappear when it exits, and running runs are stopped when the client disconnects.

### Client configuration

Claude Desktop (`claude_desktop_config.json`) and project-scoped Claude Code (`.mcp.json`) both use this shape. Use absolute paths. Desktop clients do not start the server from your project folder and do not load your shell profile.

```json
{
  "mcpServers": {
    "whittle": {
      "command": "node",
      "args": ["/absolute/path/to/whittle/web/.whittle-cli/cli/whittle.js", "mcp"],
      "env": {
        "WHITTLE_PIPELINES_DIR": "/absolute/path/to/pipelines",
        "OPENROUTER_API_KEY": "<your OpenRouter key>",
        "WHITTLE_MCP_MAX_CALLS": "30"
      }
    }
  }
}
```

With Claude Code you can also register the server from the command line. The server inherits environment variables from the Claude Code process, so keys exported in the shell you start Claude Code from are available to it:

```bash
claude mcp add whittle --env WHITTLE_PIPELINES_DIR=/absolute/path/to/pipelines \
  -- node /absolute/path/to/whittle/web/.whittle-cli/cli/whittle.js mcp
```

Do not commit a config file that contains a real key.

## Claude Code and OpenCode

The repository ships two agent integrations that wrap this MCP server: [`integrations/claude-code`](../../integrations/claude-code) (a Claude Code plugin; the repository is its marketplace) and [`integrations/opencode`](../../integrations/opencode) (an install script that adds the server, the skill and `/whittle` commands to OpenCode). Both bundle the same server build, so they never drift apart.

### Claude Code plugin

The repository is also a Claude Code plugin marketplace. The plugin bundles the MCP server (no `npm install` needed, Node.js 20+) and a skill that tells Claude how to use it safely:

```
/plugin marketplace add matthewzjm0/whittle
/plugin install whittle@whittle
```

Without `WHITTLE_PIPELINES_DIR` or `--dir`, the MCP server uses `~/.whittle/pipelines` and creates it. Besides listing, validating, running and stopping, it has `save_pipeline` (store a pipeline from JSON or shared "Copy as text" Markdown, never overwriting unless asked) and `get_pipeline` (return a pipeline as shareable Markdown or JSON). Rebuild the bundle for both integrations with `npm run plugin:build` after changing `cli/` or `lib/pipeline/`.

Pipeline files can also be shared Markdown ("Copy as text") or a plain `WHITTLE1.` share code; both work wherever a `.whittle.json` file does. Old password-protected `WHITTLE1E.` codes are no longer supported.

Limits for agent-started runs (`WHITTLE_MCP_MAX_CALLS`, `WHITTLE_MCP_MAX_TIME`, `WHITTLE_MCP_MAX_COST`) are both the defaults and ceilings: an agent may ask for lower limits, never higher ones. On a server, agents also leave one run slot free for the web app.

## Safety notes

- **Money.** Runs call paid models with your keys. The CLI applies only the caps you pass. The MCP server always applies default call and time caps because the caller is an automated agent.
- **Keys.** Keys come from the environment only. They are held in process memory for the length of a run and never written to output, NDJSON events, MCP results or logs. Host variables go only to their host; generic variables go only to the well-known providers or hosts in `WHITTLE_KEY_HOSTS`, which must include `localhost` for this machine (see above).
- **Files.** The MCP server only opens plain file names inside its pipelines folder. It rejects paths, `..`, hidden files and symlinks that resolve outside the folder. Treat pipeline files like code: prompts and HTTP blocks run with your keys.
- **Agent tools** stay off unless you enable them (`--allow-agent-tools` or `WHITTLE_ALLOW_AGENT_TOOLS=true`). When enabled, agents can read and write files only inside the workspace folder. For the stdio MCP server, that is `PIPELINE_WORKSPACE`, or `.pipeline-workspace` inside the pipelines folder; for the network endpoint (`/mcp`), the web app's workspace: `PIPELINE_WORKSPACE`, or `.pipeline-workspace` in the server's start directory (`/opt/whittle/web` on a mini PC). Hidden folders are never listed as pipelines, so file tools alone cannot add runnable pipelines. `run_command` additionally needs `PIPELINE_ALLOW_COMMANDS=true` and is not a sandbox: a command can write anywhere the server user can, including the pipelines folder.
- **Network.** Model, HTTP, Web search and Fetch page block requests go through the same guarded adapters as the web server: HTTPS to public addresses with DNS pinning, and loopback only with `PIPELINE_ALLOW_LOOPBACK=true`.
- **Content.** Inputs and outputs are sent to the models and endpoints the pipeline uses. `--json` output and MCP results can contain them. `worker-input` events include the exact messages sent to worker models.
