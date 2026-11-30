# Changelog

## Unreleased

### Added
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
- **Workspace backup and restore** (Settings): one file with pipelines, chats, models, custom blocks, artifacts and settings, never keys; restore shows a preview and keeps keys already in the browser for the same models.
- **Pipeline descriptions and example inputs** (Inspector → Pipeline details): shown in the list, searchable, exported and shared, and returned to agents by `list_pipelines` so they can pick the right pipeline.
- **Pipeline tabs, stars and search.** Open pipelines stay as tabs; starred pipelines sort first; search covers names, block names, instructions and custom blocks.
- **Autosave pipelines** (on by default): edits save after a short pause and when switching. Imported, pasted and generated pipelines stay unsaved for review.
- **Share codes.** Compact `WHITTLE1.` codes, optionally password-encrypted (`WHITTLE1E.`, AES-256-GCM).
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
- **Agent blocks are Model blocks with file tools.** `type: "agent"` is still accepted everywhere and runs through the same path as a Model block with `tools.files: true` and its `maxSteps`; resume hashes treat both the same. Model blocks accept `tools` and `maxSteps`. CLI/MCP `agent_blocks` counts every block that uses file tools; a new `web_tool_blocks` count is reported.
- Pipeline toolbar: Undo, Reset, Delete pipeline, Save. New and Duplicate live in the sidebar only.
- Settings page layout, readable sidebar action sizes, updated screenshots, smaller app icons.
- The web package is named `whittle`.

### Removed
- The Challenges goals in Settings (replaced by enforced run limits).
- Leftover create-next-app assets, an old UI mockup and an empty root lockfile.

### Fixed
- Math rendering continues after a stray backtick.
- HTML code blocks labelled `htm`, `xhtml` or `html5` are detected as pages.

## 0.2.0
- Chat math (KaTeX), larger context limits with history fitting, assembler context fix, draggable wire routing, simplified Settings, local-asset warning for generated HTML.

## 0.1.0
- Initial public release.
