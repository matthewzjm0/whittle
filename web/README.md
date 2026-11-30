# Whittle

A local-first, model-neutral pipeline builder and chat workspace for LLMs (OpenAI-compatible, Anthropic and Gemini APIs). Design multi-step pipelines (model calls, delegated "team" blocks, conditions, variables, custom HTTP/model actions) on a canvas, save them, and run them — or plain one-on-one chat — with models you connect yourself.

- Works with OpenRouter, OpenAI, DeepSeek, Anthropic and Google Gemini (native APIs), or any OpenAI-compatible endpoint; no preselected providers.
- Chats run through a saved pipeline or a single direct model, with per-conversation history, instructions, and execution choice.
- Text is extracted locally from uploaded PDF, DOCX, TXT, Markdown, and CSV files before sending.
- Optional outputs: downloadable document, spreadsheet, and archive exports.
- Long or overnight pipeline runs keep going on the server after you close the tab, with server-enforced cost, model-call and time limits, a **Runs** history, and optional completion webhooks.
- Pipelines export and import as `.whittle.json` files (never with API keys) and run headless from a CLI or a local MCP server.

![Pipeline editor](./docs/builder.png)

## Quick start

```bash
npm install
npm run dev        # http://localhost:3000/builder
npm run build      # production build
npm start          # serve the production build
```

Exported `.whittle.json` pipelines can also run outside the browser: a headless `whittle` CLI (`npm run cli:build`, then `node .whittle-cli/cli/whittle.js run my.whittle.json`) and a local stdio MCP server for MCP clients. See [`docs/cli-and-mcp.md`](./docs/cli-and-mcp.md).

## Security model

- Model API keys are saved unencrypted in browser storage. Custom-block API keys stay in memory; workspace exports exclude both.
- You connect and pay for your own models. There is no bundled key, no middleman, and no default provider; costs are billed directly to the accounts you configure.
- Workspace data (pipelines, chats, models and model keys) is stored unencrypted per-browser. Settings → Workspace backup downloads everything in one file (without API keys) and restores it in another browser; single pipelines can also be exported and imported as `.whittle.json` files. Clearing browser data removes the workspace.
- This is a single-user local tool, not a hosted multi-user service. Loopback/self-hosted endpoints are disabled by default (`PIPELINE_ALLOW_LOOPBACK=false` in `.env.example`); enable only on a machine you trust, and never expose a loopback-enabled instance to an untrusted network.
- Requests are same-origin with bounded validation in `lib/pipeline/`; the browser never talks to providers directly.
- Background runs hold API keys only in server memory while they run. Run history (inputs, outputs, events; never keys or webhook URLs) is saved on the server in `.pipeline-runs` (`PIPELINE_RUNS_DIR`) and is visible to every browser that can open this Whittle server.

See [`PIPELINE.md`](./PIPELINE.md) for the full user guide and [`ARCHITECTURE.md`](./ARCHITECTURE.md) for the contributor map.

## Testing

```bash
npm run pipeline:test   # domain selftests (Node)
npm run test:browser    # Playwright end-to-end flows
npm run typecheck
npm run lint
```

## Known limitations (alpha)

- **Reasoning effort is not sent to native Anthropic or Gemini models**; use an OpenAI-compatible gateway for effort levels there.
- **PDF text extraction is text-layer only.** Scanned/image PDFs are rejected; there is no OCR. PPTX is not accepted.
- **All model steps send and receive plain text.** Attachments become part of the prompt text on send.
- **Cost figures are estimates or provider-reported numbers**, not verified billing; delegated workers do not report per-call usage.
- **No multi-user story**, no server-side persistence, no auth. Workspace data lives in one browser.
- Imported and pasted pipelines arrive as *drafts* that must be reviewed and saved before they can run in chat. (The auto pipeline generator, hidden unless `NEXT_PUBLIC_WHITTLE_TEMPLATES=true`, produces drafts too.)

## License

[MIT](./LICENSE)
