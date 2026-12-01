# Whittle web app

This folder is the Whittle app: a Next.js (App Router, TypeScript) client, its API route, the headless `whittle` CLI and the MCP server. For what Whittle is, see the [repository README](../README.md); for how to use it, the [user guide](./PIPELINE.md).

![The pipeline editor](./docs/builder.png)

## Quick start

Requires Node.js 20.9 or newer. Run everything from this `web/` folder (the repository root has no `package.json`).

```bash
npm ci
npm run dev        # http://localhost:3000/builder (the root URL redirects there)
```

Production: `npm run build`, then `npm start`. Optional settings go in `.env.local` (start from [`.env.example`](./.env.example)); never commit `.env` files.

## Scripts

| Script | What it does |
| --- | --- |
| `npm run dev` | Development server with hot reload. |
| `npm run build` | Production build. |
| `npm start` | Serve the production build on `127.0.0.1:3000` (`npm start -- -p 3140` for another port). Local mode listens on this machine only; to reach Whittle from other devices, use server mode (`WHITTLE_ACCESS_TOKEN`, see [docs/mini-pc.md](./docs/mini-pc.md)). |
| `npm run typecheck` | TypeScript check, no emit. |
| `npm run lint` | ESLint. |
| `npm run pipeline:test` | Offline domain self-tests (runner, validation, providers against a loopback fixture, jobs, budgets, CLI, MCP, schedules). Compiles to `.pipeline-selftest/`. |
| `npm run test:browser` | Playwright end-to-end flows in `tests/browser/`. Starts the production server on port 3197, so run `npm run build` first. Needs Chromium: `npx playwright install chromium`, or point `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` at an existing binary. |
| `npm run cli:build` | Compile the headless CLI to `.whittle-cli/`. |
| `npm run whittle -- <args>` | Run the compiled CLI (`run`, `validate`, `mcp`). Use `npm run -s` or `node .whittle-cli/cli/whittle.js` when piping output. |
| `npm run plugin:build` | Bundle the CLI and MCP server into `../integrations/claude-code/dist/whittle.cjs` and copy it to `../integrations/opencode/dist/`. |

Before a pull request: `typecheck`, `lint`, `pipeline:test`, `build`, and `test:browser` for UI changes. See [`CONTRIBUTING.md`](../CONTRIBUTING.md).

```bash
PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/path/to/chromium npm run test:browser
```

## Environment variables

All are optional. The web server reads them at start; the CLI and MCP server read the ones that apply to them.

| Variable | Default | Effect |
| --- | --- | --- |
| `WHITTLE_ACCESS_TOKEN` | unset | Server mode. Protects every page, API and `/mcp`; browsers sign in at `/login`, agents send `Authorization: Bearer <token>`. Use 16+ random characters. Unset means local mode and the network MCP endpoint stays off. |
| `WHITTLE_ALLOWED_HOSTS` | unset | Local mode: extra host names or addresses the app may be opened under. Only loopback names work otherwise (this also blocks DNS rebinding). Local mode has no sign-in, so for other devices use server mode instead. Comma-separated. |
| `PIPELINE_ALLOWED_DEV_ORIGINS` | unset | Extra development origins for `next dev`. Comma-separated. |
| `WHITTLE_PIPELINES_DIR` | `~/.whittle/pipelines` | Pipeline library agents see through MCP; **Publish to agents** saves here. |
| `PIPELINE_RUNS_DIR` | `.pipeline-runs` | Background run history, one JSON file per run (no keys, but private content). |
| `WHITTLE_RUN_MAX_TIME` | `12h` | Time limit for web app runs (background or not) whose Settings set none, so a forgotten loop stops on its own. Forms like `90m`, `2h`, `1h30m`; `off` for none. |
| `WHITTLE_SCHEDULES_FILE` | `schedules.json` beside the runs folder (locally `.pipeline-schedules.json`) | Saved schedules, including webhook URLs; written readable only by the server user. |
| `PIPELINE_WORKSPACE` | `.pipeline-workspace` | Folder the file tools may read and write, created when missing. |
| `PIPELINE_ALLOW_LOOPBACK` | `false` | Allow model, HTTP, Fetch page and SearXNG endpoints on this machine (Ollama, LM Studio, a local SearXNG). LAN addresses stay blocked. Trusted machines only. |
| `PIPELINE_ALLOW_COMMANDS` | `false` | Adds `run_command` to the file tools. Not a sandbox: commands run with the server's permissions. |
| `WHITTLE_SEARCH_PROVIDER` | unset | `searxng` or `brave`: default search provider for Model block web research when the browser sends none (server mode, CLI, MCP). |
| `WHITTLE_SEARXNG_URL` | unset | SearXNG address for `searxng`; the instance must allow `format=json`. |
| `WHITTLE_BRAVE_KEY` | unset | Brave Search API key for `brave`. Never written anywhere. |
| `WHITTLE_MCP_MAX_CALLS` | `50` | Default and ceiling for model calls in agent-started runs. |
| `WHITTLE_MCP_MAX_TIME` | `30m` | Default and ceiling for run time in agent-started runs. |
| `WHITTLE_MCP_MAX_COST` | unset | Optional default and ceiling for cost (USD) in agent-started runs. |
| `WHITTLE_MCP_WAIT_TIMEOUT` | `120s` | Longest a `run_pipeline` call with `wait: true` blocks (at most `30m`). |
| `WHITTLE_ALLOW_AGENT_TOOLS` | off | Give file tools to agent-started runs (MCP) and the CLI without `--allow-agent-tools`. |
| `NEXT_PUBLIC_WHITTLE_TEMPLATES` | off | Build-time flag that shows the hidden pipeline template features. Experimental. |

The CLI, MCP server and scheduler read model keys from the environment (`OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` / `GOOGLE_API_KEY`, `WHITTLE_KEY_<MODEL_ID>`, `WHITTLE_API_KEY`, plus `WHITTLE_KEY_HOSTS` and `WHITTLE_BLOCK_KEY_<BLOCK_ID>`, which an HTTP block only uses when `WHITTLE_BLOCK_KEY_<BLOCK_ID>_HOST` names the host it calls); see [`docs/cli-and-mcp.md`](./docs/cli-and-mcp.md). The web app sends keys from the browser instead.

## Known limitations

- **Single user.** No accounts or per-user storage. The browser workspace (pipelines, chats, models, keys) lives in one browser profile, unencrypted; server-side run history and the library are shared by everyone who can open the server.
- **Reasoning effort is not sent to native Anthropic or Gemini models.** Use an OpenAI-compatible gateway for effort levels there.
- **Text only.** Model steps send and receive plain text. PDF extraction reads the text layer only (no OCR); PPTX uploads are not accepted.
- **Costs are estimates or provider-reported numbers**, not billing. A cost limit needs provider-reported cost or per-token prices on each model, otherwise the run stops at its first model call. Parallel workers that start together can overshoot a cost limit by one round of calls.
- **Resume can repeat one call.** A block that was mid-call when the server stopped runs again and may be billed twice. Runs from the stdio MCP server are kept in memory and cannot be resumed.
- **One server per runs folder.** Two servers sharing `PIPELINE_RUNS_DIR` mark each other's live runs as interrupted.
- **Schedules fire only while the server runs.** A firing missed by more than an hour is skipped.
- **Encrypted share codes** must be unlocked in the app; the CLI and MCP server read plain codes only.
- **PDF downloads** use built-in fonts and replace unsupported characters with `?`; use DOCX or HTML for non-Latin text.
- **Hard caps per run:** 256 model calls, 512 block executions, 128 pending branches.

## Further reading

- [User guide](./PIPELINE.md)
- [Architecture map](./ARCHITECTURE.md) (start here before changing code)
- [Explainer](./docs/explainer.md)
- [Mini PC / Proxmox server](./docs/mini-pc.md)
- [CLI and MCP server](./docs/cli-and-mcp.md)
- [Manual testing checklist](./docs/manual-testing.md)
- [Security policy](../SECURITY.md)

## License

[MIT](./LICENSE)
