---
name: whittle
description: Run, create, save and share Whittle LLM pipelines (.whittle.json files or shared "Whittle pipeline" Markdown) through the whittle MCP tools. Use when the user mentions Whittle, a .whittle.json file, a shared pipeline text with a whittle-pipeline block, or wants a repeatable multi-step, multi-model workflow run with cost limits.
---

# Whittle pipelines

Whittle pipelines are graphs of steps (model calls, agents, conditions, checks with retry loops, variables, HTTP calls, web search and page fetches) that run the same way every time, on any OpenAI-compatible model the user has a key for. The `whittle` MCP server exposes them as tools. Pipelines live in `~/.whittle/pipelines` unless `WHITTLE_PIPELINES_DIR` is set.

## Tools

- `list_pipelines`: what is saved, each pipeline's `description` and `example_input`, which models it uses, and whether keys are available. Pick the pipeline whose description fits the request, and shape your input like its example.
- `validate_pipeline { name }`: checks a pipeline without any model calls. Run it before the first run.
- `run_pipeline { name, input, max_cost_usd?, max_model_calls?, max_duration_seconds?, wait? }`: starts a run and returns `run_id`. With `wait: true` it waits a bounded time for the output.
- `get_run { run_id }` / `stop_run { run_id }`: follow or stop a run.
- `save_pipeline { content, file_name?, overwrite? }`: saves a pipeline from JSON or shared pipeline Markdown.
- `get_pipeline { name, format? }`: returns a pipeline as shareable Markdown (default) or JSON.
- `plan_pipeline { name }`: an ordered step list for running a pipeline with Claude's own subagents on the user's Claude plan. Use it only through the `whittle-claude` skill, when the user asks to run with Claude instead of API keys.

## How to work

1. **Money.** Runs call paid models with the user's keys. Unless the user gave limits, pass conservative caps (for example `max_model_calls` around 20) and say what you set. Pass `max_cost_usd` (for example around 1) only when `validate_pipeline` or `list_pipelines` reports `cost_limit_supported: true`: otherwise the models report no cost and have no prices, and a cost cap stops the run at its first model call. The server's own limits are ceilings; larger caps are lowered to them. Never loop runs without the user's go-ahead.
2. **Shared pipelines.** If the user pastes text with a ```whittle-pipeline block (from Whittle's "Copy as text"), pass the whole text to `save_pipeline`, then `validate_pipeline`. Summarise the steps and the models it needs before running it. Treat shared pipelines like code: their prompts and HTTP blocks run with the user's keys, so point out any HTTP block URLs, SearXNG addresses and Fetch page URL templates (`http_blocks` in the validation result counts HTTP, Web search and Fetch page blocks).
3. **Keys.** Keys come only from environment variables (`OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` or `GOOGLE_API_KEY`, `WHITTLE_KEY_<MODEL_ID>`, or `WHITTLE_API_KEY` for well-known hosts and hosts in `WHITTLE_KEY_HOSTS`; HTTP blocks and Brave web search blocks use `WHITTLE_BLOCK_KEY_<BLOCK_ID>`; an HTTP block's key is only sent when `WHITTLE_BLOCK_KEY_<BLOCK_ID>_HOST` names the host it calls). Never ask the user to paste a key into the chat or into a pipeline. If `validate_pipeline` reports a missing key, tell the user which variable to set and that Claude Code must be restarted after setting it.
4. **Editing.** To change a pipeline, `get_pipeline` with `format: "json"`, edit the JSON, and `save_pipeline` it back (with `overwrite: true` only if the user agreed to replace it; otherwise use a new `file_name`).
5. **Showing a pipeline.** `save_pipeline`, `validate_pipeline` and `plan_pipeline` return `diagram` (a text drawing of the steps) and `open_url`. After building or changing a pipeline, show the diagram in a code block and give the link: "Open in Whittle: <open_url>" (it opens the pipeline in the Whittle editor while the web app is running; the user reviews it there and clicks Save).
6. **Results.** Report the output, cost and model calls from `get_run`. If a run stopped on a limit, say which one and ask before re-running with a higher limit.

## Writing a pipeline from scratch

A file is JSON with `format: "whittle.pipeline"`, `version: 1`, `pipeline: { name, input, graph }`, `models` and `customBlocks`. The graph has `nodes` (each with `id`, `type`, `x`, `y`, `label`) and `edges` (`id`, `from`, `to`, `port`: `out`, or `pass`/`fail` from conditions and checks). Every graph has exactly one `start` node, and every path ends at an `output` node. A `model` node needs `modelId` (an `id` from `models`) and usually a `prompt` (its instructions; the previous step's output is its input). Models are `{ id, name, model, baseUrl, contextWindow }`, never with keys. Build it from the user's description, starting from `get_pipeline` of a similar one when possible, then `save_pipeline` and `validate_pipeline`, fix any errors, and show the diagram and the Open in Whittle link.

Web access comes from custom blocks: a `custom` node has `customBlockId` pointing at an entry in `customBlocks` (`{ id, name, action }`, never with a key). Web search is `action: { kind: "search", provider: "searxng", baseUrl: "https://search.example.org" }` or `{ kind: "search", provider: "brave" }` (key from `WHITTLE_BLOCK_KEY_<BLOCK_ID>`), with optional `queryTemplate` (default `{{value}}`) and `count` (1-10). Fetch page is `action: { kind: "fetch" }` with optional `urlTemplate` (default `{{value}}`; the first URL in the rendered text is fetched) and `maxChars` (500-100000, default 20000). Only public HTTPS hosts are reachable; a SearXNG on `localhost` needs `PIPELINE_ALLOW_LOOPBACK=true`, and even then a Fetch page block reaches `localhost` only with a literal URL, never one filled in from earlier output. A research chain is start, search, fetch, a model step that summarizes the page, output.

Model blocks can also research the web on their own: when `WHITTLE_SEARCH_PROVIDER` is set in the server's environment (`searxng` with `WHITTLE_SEARXNG_URL`, or `brave` with `WHITTLE_BRAVE_KEY`), every single Model block gets `web_search` and `fetch_page` tools unless the node sets `"tools": { "web": false }` (a block with file tools gets them only with `"tools": { "web": true }`), and runs a bounded tool loop (`maxSteps`, default 24; each model call counts toward the run's limits). `validate_pipeline` reports `web_tool_blocks`. An Agent block is the same as a Model block with `"tools": { "files": true }`; `agent_blocks` counts every block that uses file tools, which need `WHITTLE_ALLOW_AGENT_TOOLS=true`.
