# Whittle

Whittle is a local, bring-your-own-keys pipeline studio for LLMs. You lay out multi-step pipelines on a canvas (research, draft, check, polish), chat through them, leave them running overnight under hard cost, call and time limits, and call them from AI agents such as Claude Code and OpenCode. There is no hosted service, no bundled key and no default provider: requests go from your machine to the providers you connect.

![The pipeline editor with a five-step research brief pipeline](./web/docs/builder.png)

New to Whittle? Start with the [explainer](./web/docs/explainer.md).

## Features

**Build**
- Canvas editor: drag blocks, wire outputs to inputs, fork and rejoin branches, route wires by hand, zoom, undo.
- Model blocks in four modes: single model, orchestrator, worker (run in parallel) and assembler.
- Model blocks can use tools: **web research** (`web_search`, `fetch_page` through SearXNG or Brave Search) and **workspace files** (read, list, write, edit inside one server folder).
- Check blocks (contains, regex, length, number and variable tests) with a fail edge that loops back for a bounded number of retries.
- Conditions, variables, HTTP API calls, Web search and Fetch page blocks, and a Cost so far block.
- Pipeline descriptions and example inputs, shown in the library and to agents.
- Tabs, stars, search and autosave for your pipelines.

**Run**
- Chat with a single model or through a saved pipeline, with file attachments (PDF, DOCX, TXT, Markdown, CSV) and downloads (PDF, DOCX, PPTX, XLSX, CSV, HTML, ZIP and more).
- Background runs: pipeline chats keep going on the server after you close the tab.
- Run limits for cost (USD), model calls and wall-clock time, enforced by the server.
- Resume: an interrupted run continues from its last completed block.
- Schedules: run a pipeline daily, on weekdays or every N hours, with limits.
- Runs tab with status, duration, model calls, cost, error and output for every run.
- Completion webhooks and browser notifications.

**Share**
- Export and import single pipelines as `.whittle.json` files.
- Copy as text: readable Markdown with an importable data block.
- Share codes (`WHITTLE1.`): the whole pipeline in one line of text.
- Workspace backup and restore in one file.
- None of these ever include API keys; imported pipelines arrive as drafts to review.

**Agents**
- MCP server with `list_pipelines`, `validate_pipeline`, `run_pipeline`, `get_run`, `stop_run`, `save_pipeline` and `get_pipeline`.
- Claude Code plugin and OpenCode integration, each with a skill that teaches the agent when and how to use Whittle.
- Headless `whittle` CLI for scripts and cron jobs.

**Server**
- Runs as an always-on service on a mini PC or in a Proxmox container, with install and update scripts.
- Sign-in token protecting every page, API and the network MCP endpoint.

## Quick start

Requires Node.js 20.9 or newer.

```bash
git clone https://github.com/matthewzjm0/whittle
cd whittle/web
npm ci
npm run dev        # http://localhost:3000/builder
```

Open **Settings** and click **+ Add model**, pick a provider, paste your key and choose a model. For a production build run `npm run build`, then `npm start`. On Windows, `Whittle.bat` in the repository root builds once if needed and starts the app on port 3000.

Developer details, scripts and environment variables: [`web/README.md`](./web/README.md).

## Run on a mini PC

Whittle can run as a systemd service on an always-on machine (for example a Debian container on Proxmox) with a sign-in token. Runs keep going with your laptop closed, schedules fire on time, and agents anywhere on your home network can use your pipelines through `http://<mini-pc>:3000/mcp`. An optional `--with-searxng` flag installs a private search service for web research. See [`web/docs/mini-pc.md`](./web/docs/mini-pc.md).

## Use from an AI agent

**Claude Code** ([`integrations/claude-code`](./integrations/claude-code)):

```
/plugin marketplace add matthewzjm0/whittle
/plugin install whittle@whittle
```

**OpenCode** ([`integrations/opencode`](./integrations/opencode)):

```bash
whittle/integrations/opencode/install.sh
```

The agent can then find a pipeline by what it does, run it with limits (50 model calls and 30 minutes unless set lower), and save pipelines people share with you. Keys come from the environment the agent was started in. To use a mini PC instead of local files, see step 5 of the mini PC guide. Details: [`web/docs/cli-and-mcp.md`](./web/docs/cli-and-mcp.md).

## Supported providers

| Provider | How |
| --- | --- |
| OpenRouter, OpenAI, DeepSeek | Presets in **Add model** (OpenAI-compatible API) |
| Anthropic | Native Messages API |
| Google Gemini | Native generateContent API |
| Anything OpenAI-compatible | Custom base URL, including Ollama and LM Studio on the same machine (needs `PIPELINE_ALLOW_LOOPBACK=true`) |

Model lists are fetched from the provider where available; otherwise you enter the model ID.

## Security model

- **Single user.** Whittle is a personal tool, not a multi-user service. In local mode it has no login; in server mode one access token protects everything. Do not expose it to the internet; use a VPN for remote access.
- **Your keys, your bills.** Keys you add in the browser are stored unencrypted in that browser's storage and sent only with the requests that need them. They are never written to exports, share codes, backups, run history or logs. Agent and scheduled runs use keys from the server's environment.
- **Guarded network access.** The browser never calls providers directly. The server only calls HTTPS endpoints on public hosts, pins DNS, blocks private addresses and redirects, and caps sizes and timeouts. Endpoints on the same machine are off unless `PIPELINE_ALLOW_LOOPBACK=true`.
- **Risky features are opt-in.** File tools for agent-started runs and `run_command` (which is not a sandbox) are off by default.
- **Run history is private data.** It holds inputs and outputs (never keys) on the server; keep that machine trusted.

Report vulnerabilities privately as described in [`SECURITY.md`](./SECURITY.md).

## Documentation

- [Explainer](./web/docs/explainer.md): a guided tour for new users
- [User guide](./web/PIPELINE.md): every block, setting and limit
- [Mini PC / Proxmox server](./web/docs/mini-pc.md)
- [CLI and MCP server](./web/docs/cli-and-mcp.md)
- [Developer README](./web/README.md) and [architecture map](./web/ARCHITECTURE.md)
- [Manual testing checklist](./web/docs/manual-testing.md)
- [Changelog](./CHANGELOG.md)

## Contributing

Issues and pull requests are welcome. See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for setup, the checks every change must pass and pull request expectations.

## License

[MIT](./LICENSE), copyright Matthew Mo.
