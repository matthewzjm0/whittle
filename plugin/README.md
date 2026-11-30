# Whittle plugin for Claude Code

Lets Claude list, validate, run, stop, save and share your Whittle pipelines through a local MCP server. The server is bundled (`dist/whittle.cjs`), so it only needs Node.js 20 or newer.

## Install

```
/plugin marketplace add matthewzjm0/whittle
/plugin install whittle@whittle
```

Pipelines are read from `~/.whittle/pipelines` (created on first start), or from `WHITTLE_PIPELINES_DIR` if it is set. API keys come from the environment that Claude Code was started in: `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, or the variables described in the main repository's `web/docs/cli-and-mcp.md`. Runs started by Claude are capped at 50 model calls and 30 minutes unless you or Claude set lower limits.

## Rebuild

From `web/`: `npm run plugin:build`, then commit `plugin/dist/whittle.cjs`.
