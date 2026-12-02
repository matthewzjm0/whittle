# Whittle for OpenCode

Lets OpenCode list, validate, run, stop, save and share your Whittle pipelines through a local MCP server, with a skill that tells the agent how to use them safely and two slash commands. The server is bundled (`dist/whittle.cjs`), so it only needs Node.js 20 or newer.

## Install

```bash
git clone https://github.com/matthewzjm0/whittle
```

```bash
whittle/integrations/opencode/install.sh
```

The script copies the server, the `whittle` skill and the commands into `~/.config/opencode/` and registers the MCP server with `opencode mcp add whittle -- node <path>/whittle.cjs mcp`. To set it up by hand instead, copy those files yourself and add the `mcp` block from [`opencode.example.jsonc`](./opencode.example.jsonc) to `~/.config/opencode/opencode.jsonc`, with the absolute path to `whittle.cjs` (OpenCode does not expand `~`).

## Use

- `/whittle make me a presentation about our Q3 results`: finds the best-matching pipeline, runs it with limits (20 model calls, $1 unless you say otherwise) and returns the output.
- `/whittle-save <shared pipeline text or share code>`: saves a pipeline someone shared, validates it and summarises what it does, without running it.
- Or just ask in plain language; the `whittle` skill tells the agent when and how to use the tools.

Pipelines are read from `~/.whittle/pipelines` (created on first start), or from `WHITTLE_PIPELINES_DIR`. API keys come only from the environment OpenCode was started in (`OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, and the others in the main repo's `web/docs/cli-and-mcp.md`). Runs are capped at 50 model calls and 30 minutes unless you or the agent set lower limits.

**Getting pipelines into that folder:** if the Whittle web app runs on the same computer (opened at `http://localhost:3000`), open a pipeline and click **Publish to agents**; it is saved straight into `~/.whittle/pipelines`. Publish again after editing. You can also paste a share code or Copy as text into the chat and ask the agent to save it, or copy an exported `.whittle.json` file into the folder.

## Rebuild

From `web/`: `npm run plugin:build` rebuilds `dist/whittle.cjs` for both the Claude Code and OpenCode integrations.
