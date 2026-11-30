# Whittle

A local-first, model-neutral pipeline builder and chat workspace for LLMs (OpenAI-compatible, Anthropic and Gemini APIs). Design multi-step pipelines (model calls, orchestrator/worker groups, agent blocks, checks, variables, custom HTTP actions) on a canvas, save them, and run them, or chat one-on-one, with models you connect yourself.

- Works with OpenRouter, OpenAI, DeepSeek, Anthropic and Google Gemini (native APIs), or any OpenAI-compatible endpoint. No bundled key, no default provider, no middleman.
- Runs on your machine. Workspace data stays in your browser; requests go through the app's own local server route.
- Single-user local tool, not a hosted multi-user service.

![Pipeline editor](./web/docs/builder.png)

## Quick start

Requires Node.js 20.9 or newer.

```bash
cd web
npm ci
npm run dev        # http://localhost:3000/builder
```

For a production build, run `npm run build` and then `npm start`. On Windows, `Whittle.bat` in the repository root builds once if needed, starts the production server on port 3000 and opens the app.

See [`web/README.md`](./web/README.md) for features, the security model and known limitations, and [`web/PIPELINE.md`](./web/PIPELINE.md) for the full user guide.

## Contributing

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for setup, checks and pull request expectations, and [`SECURITY.md`](./SECURITY.md) for reporting vulnerabilities.

## License

[Apache-2.0](./LICENSE). See [`NOTICE`](./NOTICE). Releases up to and including v0.2.0 were published under MIT.

## Run it on a mini PC

Whittle can run as an always-on service (for example in a Proxmox container) with a sign-in token, so runs keep going with your laptop closed and agents anywhere on your network can use your pipelines through its MCP endpoint. See [`web/docs/mini-pc.md`](web/docs/mini-pc.md).

## Use Whittle from an AI agent

Pick the setup for the agent you use. Both connect the agent to your pipelines through the same bundled MCP server and teach it with the same `whittle` skill.

- **Claude Code:** [`integrations/claude-code`](integrations/claude-code). Install with `/plugin marketplace add matthewzjm0/whittle`, then `/plugin install whittle@whittle`.
- **OpenCode:** [`integrations/opencode`](integrations/opencode). Install with `integrations/opencode/install.sh`; adds the `/whittle` and `/whittle-save` commands.

Either way the agent can find a pipeline by what it does, run it with limits, and save pipelines people share with you. See [`web/docs/cli-and-mcp.md`](web/docs/cli-and-mcp.md).
