# Changelog

## 0.3.0 (2026-12-06)

### Changed
- **Simpler interface.** One home for models (Settings → + Add model; other screens link there). The Pipelines section has **+ New** and a **⋯** menu (Import…, Open from agents); the open pipeline's row has its own **⋯** (Duplicate, Share…, Publish to agents). Import… takes a file or pasted text and codes; Share… copies a share code or text, or downloads the file. Chat picks a model or pipeline from one list. Settings shows run limits, autosave and backup, with the rest under Advanced. Most explanatory text is gone; the canvas tips are behind a **?** button.

### Removed
- Password-protected share codes. Plain `WHITTLE1.` codes stay; old `WHITTLE1E.` codes are refused with a clear message.

### Added
- **Agents build, you see.** `save_pipeline`, `validate_pipeline` and `plan_pipeline` return a text `diagram` of the steps and an `open_url` (`/builder?open=<file>`, base from `WHITTLE_WEB_URL`, default `http://localhost:3000`) that opens the pipeline in the editor as a draft. New **Open from agents** button lists the agents library (`library-get` API mode). Imported pipelines whose blocks overlap are arranged automatically.
- **Run with Claude (Claude Code plugin).** New `plan_pipeline` MCP tool and `whittle-claude` skill: Claude Code carries out a pipeline itself with its own subagents on the user's Claude plan, with no API keys. Non-Anthropic models are swapped for Haiku (workers) or Sonnet (everything else) and reported.
- **Web research on Model blocks.** Model blocks can call `web_search` and `fetch_page` on their own, through the same guarded transport as the Web search and Fetch page blocks. The search provider (SearXNG address or Brave Search with a memory-only key) is set once per run (`webResearch` in run requests; server default from `WHITTLE_SEARCH_PROVIDER`, `WHITTLE_SEARXNG_URL`, `WHITTLE_BRAVE_KEY` for server mode, CLI and MCP). Web is on by default for single Model blocks when a provider is configured, unless a block sets `tools.web: false`; such a block runs a bounded tool loop (`maxSteps`) in which every model call counts toward run limits, with tool calls shown as step events. Without a provider, Model blocks make one call exactly as before.
- **`install.sh --with-searxng`** installs a private SearXNG on `127.0.0.1:8888` and points Whittle at it (sets `PIPELINE_ALLOW_LOOPBACK=true`; see `web/docs/mini-pc.md` for the tradeoff).
- **Background runs.** Pipeline chats run on the server and keep going after the tab closes or reloads; the reply is delivered when the page comes back. Stop cancels the run on the server. On by default; can be turned off in Settings.
- **Run limits.** Per-run cost (USD), model-call and wall-clock time caps, enforced by the server for background and streamed runs. With a cost cap set, a model that reports no cost and has no per-token prices stops the run instead of continuing with unknown spend.
- **Runs tab.** Server-side run history with status, duration, model calls, cost, error and output; stop, delete and open-conversation actions. Runs stopped by a cap show "Limit reached". Runs cut off by a server restart show as Interrupted.
- **Resumable background runs.** The server checkpoints a background run after each completed block (never with keys). A run interrupted by a server restart resumes from its last completed block when the page reconnects, or with **Resume** in the Runs tab ("Interrupted · resumable"), by resending the same request; it keeps its id, events and limits, with the spend so far counted. A block that was mid-call when the server died runs again and may be billed twice. If the pipeline, models or conversation changed, the resume is refused and the message can be retried. New API mode `run-resume`. Not available for MCP runs, which are kept in memory only.
- **Completion notifications.** Optional HTTPS webhook with a JSON summary, and an optional browser notification.
- **Pipeline files.** Export and import single pipelines as `.whittle.json` (never with API keys; export is blocked if a field looks like a credential).
- **Headless CLI** (`whittle run`, `whittle validate`) and a **stdio MCP server** (`list_pipelines`, `validate_pipeline`, `run_pipeline`, `get_run`, `stop_run`) for `.whittle.json` files. See `web/docs/cli-and-mcp.md`.
- Typing in the chat box with no conversation selected starts one.
- **`whittle doctor`** checks a machine's setup (mode and token, service, keys by name, pipelines, search service, switches, limits) and explains problems in plain words; on a mini PC it reads `/etc/whittle/whittle.env`.
- **Redo** in the pipeline editor (button, Ctrl+Shift+Z or Ctrl+Y).
- **Workspace backup and restore** (Settings): one file with pipelines, chats, models, custom blocks, artifacts and settings, never keys; restore shows a preview and keeps keys already in the browser for the same models.
- **Pipeline descriptions and example inputs** (Inspector → Pipeline details): shown in the list, searchable, exported and shared, and returned to agents by `list_pipelines` so they can pick the right pipeline.
- **Pipeline tabs, stars and search.** Open pipelines stay as tabs; starred pipelines sort first; search covers names, block names, instructions and custom blocks.
- **Autosave pipelines** (on by default): edits save after a short pause and when switching. Imported, pasted and generated pipelines stay unsaved for review.
- **Share codes.** Compact `WHITTLE1.` codes: the whole pipeline in one line of text.
- **Share as text.** Copy as text produces readable Markdown with an importable data block; Paste pipeline imports it.
- **Server mode for a mini PC.** Proxmox/Debian install and update scripts with a systemd service; `WHITTLE_ACCESS_TOKEN` sign-in for the web app and APIs; a network MCP endpoint at `/mcp` (Bearer token) whose runs share the web app's Runs tab; **Publish to agents** puts pipelines into the server's library. Guide: `web/docs/mini-pc.md`.
- **Scheduled runs on the server.** A Schedules section in the Runs tab runs a pipeline from the server's library daily, on weekdays or every N hours, in a chosen time zone, with required model-call and time limits, an optional cost limit and an optional completion webhook (never returned by the API). Runs use the server's keys and appear in the Runs tab; overlapping or unrunnable firings are skipped with a reason; a firing missed while the server was down runs once at startup if it was due within the last hour. API modes `schedule-list`, `schedule-save`, `schedule-delete`, `schedule-run-now`; stored in `WHITTLE_SCHEDULES_FILE` or `schedules.json` beside the run history.
- **OpenCode integration** (`integrations/opencode`): install script, the `whittle` skill, and `/whittle` and `/whittle-save` commands, using the same bundled MCP server.
- **Claude Code plugin** (this repo is a marketplace; now in `integrations/claude-code`): bundled MCP server plus a skill; new `save_pipeline` and `get_pipeline` tools; default pipelines folder `~/.whittle/pipelines`.
- Root README, CONTRIBUTING, SECURITY and a CI workflow.
- **Native Anthropic and Google Gemini APIs.** Models can use the Anthropic Messages API or the Gemini generateContent API directly (new `api` model field, new presets in Add model), including model discovery and Agent tool calls. The headless CLI reads `ANTHROPIC_API_KEY`, and `GEMINI_API_KEY` then `GOOGLE_API_KEY`. Reasoning effort is not sent to these APIs.
- **Custom base URL for native Anthropic and Gemini models.** An optional, collapsed field in Add model for a proxy or gateway that speaks the native API; validated like other endpoints. Provider-specific CLI key variables are still only sent to the official hosts.
- **Paginated model discovery.** Anthropic, Gemini and paginating OpenAI-compatible model lists are followed for up to 10 pages and 1,000 models within one timeout.
- **Web search and Fetch page custom blocks.** Web search queries a SearXNG instance (JSON format; same-machine SearXNG needs `PIPELINE_ALLOW_LOOPBACK=true`) or the Brave Search API (memory-only key, `WHITTLE_BLOCK_KEY_<ID>` in the CLI) and outputs numbered results. Fetch page downloads one public HTTPS page (up to 3 redirects, each re-validated and DNS-pinned) and outputs its title, final URL and readable text without running scripts, cut at a configurable length with a note. Both use the same guarded transport as HTTP blocks and make no model calls.

### Changed
- **Breaking for CLI and MCP users: HTTP block keys need a host binding.** `WHITTLE_BLOCK_KEY_<ID>` is only sent when `WHITTLE_BLOCK_KEY_<ID>_HOST` names the exact host the block calls (and a key bound to another host is never sent to Brave Search). The generic `WHITTLE_API_KEY` and `WHITTLE_KEY_*` keys only go to well-known provider hosts and hosts listed in `WHITTLE_KEY_HOSTS` (`localhost` for a local model server that needs a key). The run completion webhook URL is no longer included in workspace backups.
- **`WHITTLE_MCP_MAX_*` are ceilings**: agents can ask for lower caps, never higher ones. `list_pipelines` and `validate_pipeline` report `cost_limit_supported`. `wait: true` blocks for at most 45 seconds by default (was 120) and sends progress notifications while it waits.
- **Local mode listens on this machine only.** `npm run dev` and `npm start` bind to `127.0.0.1`, and without an access token only loopback names (and `WHITTLE_ALLOWED_HOSTS`) are accepted. For other devices, use server mode.
- **Web research is off by default for blocks with file tools** (Agent blocks, Model blocks with Workspace files) unless the block turns it on, and the model's `fetch_page` never reaches this machine, even with `PIPELINE_ALLOW_LOOPBACK`. Fetch page blocks reach loopback only with a literal URL.
- Settings → Search service has **Server default** and **Off**: Off turns web research off for that browser's runs even when the server has a default search service.
- Web app runs without a time limit stop after 12 hours (`WHITTLE_RUN_MAX_TIME`, `off` for none).
- Text inserted into an HTTP block's JSON body is JSON-escaped, so quotes and newlines in model output stay inside their string.
- A block executes at most 128 tool calls; later calls return an error to the model.
- Restoring a workspace backup leaves pipelines with HTTP API or Fetch page blocks unsaved for review, and backups only refuse when one of your real keys appears in them.
- `update.sh` follows the installed branch, stops the service while building and goes back to the previous version if the build fails.
- Templates and the pipeline generator are hidden (set `NEXT_PUBLIC_WHITTLE_TEMPLATES=true` to show them); the Agent palette entry is gone (use a Model block's Tools section).
- **Agent blocks are Model blocks with file tools.** `type: "agent"` is still accepted everywhere and runs through the same path as a Model block with `tools.files: true` and its `maxSteps`; resume hashes treat both the same. Model blocks accept `tools` and `maxSteps`. CLI/MCP `agent_blocks` counts every block that uses file tools; a new `web_tool_blocks` count is reported.
- Pipeline toolbar: Undo, Reset, Delete pipeline, Save. New and Duplicate live in the sidebar only.
- Settings page layout, readable sidebar action sizes, updated screenshots, smaller app icons.
- The web package is named `whittle`.

### Removed
- The Challenges goals in Settings (replaced by enforced run limits).
- Leftover create-next-app assets, an old UI mockup and an empty root lockfile.

### Fixed
- Second full review (Nov 30): server-mode errors kept their real status instead of turning into 502/503 (duplicate module copies); a schedules file that cannot be written no longer re-fires due runs on every request or stops the timer; joins use only the latest output of a source a retry re-ran; loop handling no longer depends on the order edges are stored in, and a retry that re-runs only one of a join's branches reuses the other branches' last output instead of failing; workspace tools refuse broken links and links to `.git`/`.env`, and the protection ignores case; a saved workspace that fails to load shows a banner instead of silently never saving again; two open tabs no longer overwrite each other; one Ctrl+Z no longer undoes a long editing session; long runs of backslashes no longer freeze the chat; run limit fields accept "0.50"; Copy as text quotes the description; the OpenCode config example and install command; env file comments that kept switches off after uncommenting.
- Math rendering continues after a stray backtick.
- HTML code blocks labelled `htm`, `xhtml` or `html5` are detected as pages.

## 0.2.0
- Chat math (KaTeX), larger context limits with history fitting, assembler context fix, draggable wire routing, simplified Settings, local-asset warning for generated HTML.

## 0.1.0
- Initial public release.
