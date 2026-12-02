# Whittle plugin for Claude Code

Lets Claude Code list, validate, run, stop, save and share your Whittle pipelines through a local MCP server. The server is bundled (`dist/whittle.cjs`), so it only needs Node.js 20 or newer.

## Install

```
/plugin marketplace add matthewzjm0/whittle
/plugin install whittle@whittle
```

Pipelines are read from `~/.whittle/pipelines` (created on first start), or from `WHITTLE_PIPELINES_DIR` if it is set. API keys come from the environment that Claude Code was started in: `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, or the variables described in the main repository's `web/docs/cli-and-mcp.md`. Runs started by Claude are capped at 50 model calls and 30 minutes unless you or Claude set lower limits.

**Getting pipelines into that folder:** if the Whittle web app runs on the same computer (opened at `http://localhost:3000`), open a pipeline and click **Publish to agents**; it is saved straight into `~/.whittle/pipelines`. Publish again after editing. You can also paste a share code or Copy as text into the chat and ask the agent to save it, or copy an exported `.whittle.json` file into the folder.

## Run with Claude (no API keys)

Ask Claude Code to "run <pipeline> with Claude". The `whittle-claude` skill gets the steps from `plan_pipeline` and runs each model step as a Claude Code subagent, so it uses your Claude plan instead of API keys. Models that are not Claude are swapped for Haiku (workers) or Sonnet (everything else), and Claude tells you which. It only runs while Claude Code is open, and your plan's usage limits apply instead of Whittle's cost limits.

## Rebuild

From `web/`: `npm run plugin:build` (rebuilds the server for both integrations), then commit `integrations/claude-code/dist/whittle.cjs` and `integrations/opencode/dist/whittle.cjs`.

Using OpenCode instead? See [`../opencode`](../opencode).
