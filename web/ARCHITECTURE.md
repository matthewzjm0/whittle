# Web app architecture map

This is a contributor map, not a product guide. For setup and user-facing behavior, see [`README.md`](./README.md) and [`PIPELINE.md`](./PIPELINE.md); for contribution workflow, see the repository's [`CONTRIBUTING.md`](../CONTRIBUTING.md).

## Main flow

- `app/builder/` renders the client-side app. `components/pipeline/PipelineStudio.tsx` is the top-level coordinator and the owner of shared state: it holds the workspace state, selection, run marks and dialogs, implements graph/pipeline/conversation edits and `sendMessage`, and passes state and callbacks down as props. The pieces it composes, all in `components/pipeline/`:
  - Hooks: `useStudioPersistence.ts` (owns `StudioState`; loads it from browser storage after hydration, debounced saves flushed on hide/close, pipeline autosave), `useBackgroundRuns.ts` (streaming and background pipeline runs for chat: start, follow, resume after a server restart, stop, reconnect to pending runs after a reload, deliver replies), `usePipelineSharing.ts` (export/import files, copy as text, share codes, paste, publish to agents).
  - Views (one per header tab): `ChatView.tsx`, `PipelineEditorView.tsx` (open-pipeline tabs, toolbar, `PipelineCanvas`), `RunsView.tsx` (wraps `RunHistory`), `SettingsView.tsx`.
  - Inspector: `PipelineInspector.tsx` (pipeline details, worker input, step output, graph check) with `BlockInspector.tsx` (settings of the selected block, including model and agent blocks), and `ChatContextInspector.tsx`.
  - Sidebar sections: `PipelineLibrary.tsx` (search, stars, create/share/import/publish), `BlockPalette.tsx`, `CustomBlockLibrary.tsx`, `ModelLibrary.tsx`, `ConversationList.tsx`.
  - Shared helpers in `studio-helpers.ts`; `feature-flags.ts` holds `SHOW_PIPELINE_TEMPLATES` (off unless `NEXT_PUBLIC_WHITTLE_TEMPLATES=true`), which hides `AutoPipelineGenerator` and `BlueprintGallery`.
- `components/pipeline/studio-state.ts` defines workspace and conversation data, local-storage serialization/restoration, credential stripping, and chat-input formatting. The storage key and migrations are compatibility-sensitive.
- `components/pipeline/PipelineCanvas.tsx` renders and edits the graph. Supporting UI is in neighboring components; pure graph and execution logic belongs in `lib/pipeline/`.
- Chat can call a model directly or use a selected **saved** pipeline. A pipeline chat request formats the conversation into pipeline input; `components/pipeline/file-input.ts` extracts supported file text in the browser and puts it in the draft. Attachments are not uploaded until the user sends the message. `components/pipeline/ChatMessageList.tsx` isolates message-history rendering and output exports; the chat tab is `ChatView.tsx`, and sending remains in `PipelineStudio.tsx`.
- `app/api/pipeline/route.ts` is the thin Node.js route. `lib/pipeline/http.ts` validates requests and handles model discovery, direct chat, streamed pipeline execution, and the background-run modes (`run-start`, `run-resume`, `run-status`, `run-list`, `run-stop`, `run-delete`). `lib/pipeline/runner.ts` executes the graph; provider/network adapters are in `lib/pipeline/provider.ts` (OpenAI-compatible transport plus the shared DNS-pinned JSON transport); request shaping and reply parsing for the native Anthropic and Gemini APIs are pure functions in `lib/pipeline/provider-native.ts`, selected by the model's `api` field.
- Agent blocks run a bounded tool loop from `lib/pipeline/agent.ts` against workspace tools built by `lib/pipeline/tools.ts`. `lib/pipeline/http.ts` creates the workspace folder (`.pipeline-workspace` by default, `PIPELINE_WORKSPACE` override) and injects the tool set, so `index.ts` stays browser-safe.
- Check blocks (`lib/pipeline/check.ts`) run deterministic tests and route pass/fail; they exist both as a legacy standalone node type and as a `CustomAction` kind `"check"` (`{ operator, value?, retries? }`). The fail edge may loop back, bounded by a per-block override (`node.checkRetries` / `action.retries`) falling back to the per-run `maxCheckRetries` request field, and the global execution caps. `validation.ts` no longer rejects cycles; the runner's caps plus the retry budget keep loops terminating. Custom check definitions make their node branch (pass/fail ports) in `validateGraphIssues`; when `customBlocks` is absent the port checks stay lenient. Block output variables (`outputVariables`) are written into the branch's variable map in `runner.ts`.
- Background runs: `lib/pipeline/jobs.ts` (`RunManager`, one per server process via `runManager()` in `http.ts`) runs a pipeline independently of the request that started it, keeps keys in memory only, saves per-run history files without keys, marks runs interrupted after a restart, and limits concurrency. `runPipeline` reports a keyless, versioned checkpoint after each completed block (`onCheckpoint`, encoded and strictly validated in `lib/pipeline/checkpoint.ts`); the manager saves the latest one with a hash of the keyless request, and `resume()` continues an interrupted run from it (`resumeFrom`) when the resent request hashes the same, with budget spend carried over via `withRunBudget`'s initial spend. `lib/pipeline/budget.ts` (`withRunBudget`) wraps the run's `complete` to enforce cost, model-call and time caps for every model call. In the browser, `components/pipeline/background-run.ts` starts and follows runs, `useBackgroundRuns.ts` stores a `pendingRun` on the conversation, reconnects after a reload and resumes interrupted runs with the request rebuilt by `run-request.ts` (the same builder that starts them), and `RunHistory.tsx` is the Runs tab.
- `cli/` is the headless runner: `whittle run`/`validate` (`commands.ts`, shared run engine in `engine.ts`, env-only key resolution in `keys.ts`) and a stdio MCP server (`mcp/handlers.ts` holds the testable tool handlers on top of `lib/pipeline/jobs.ts`; `mcp/server.ts` is transport wiring only). It parses files with `parsePipelineFile` from `components/pipeline/pipeline-file.ts`, builds with `tsconfig.cli.json`, and is documented in `docs/cli-and-mcp.md`.
- `components/pipeline/OutputExports.tsx` and `components/pipeline/file-export/` validate output specs and produce downloadable artifacts.

## Invariants to preserve

- Pipeline editing and chat are distinct sections. Chat executes a saved pipeline; do not silently run an unsaved editor graph. Autosave only saves the user's own edits (tracked by `userEditRef` in `PipelineStudio.tsx`, consumed by `useStudioPersistence.ts`); imported, pasted and generated pipelines must stay unsaved until the user edits or saves them.
- API keys are held in live client state and sent only in the relevant request. `studio-state.ts` deliberately omits keys during serialization and strips them during restore. Never add credentials to local storage, exports, logs, or test fixtures with real secrets.
- Pipeline requests pass through the same-origin, bounded-request validation in `lib/pipeline/http.ts` and `lib/pipeline/validation.ts`. Do not bypass these with direct provider calls from the browser.
- File extraction is local, but sent message text is conversation content: it is persisted with the workspace and may be sent to configured model/HTTP endpoints after the user submits it.
- Keep `lib/pipeline/index.ts` browser-safe. Server networking is imported directly from `lib/pipeline/provider.ts` (and `provider-native.ts`, which uses `node:crypto`) by server-side code; `jobs.ts` and `tools.ts` are server-only too (the browser imports only their types).
- With `WHITTLE_ACCESS_TOKEN` set, `proxy.ts` must keep every page, API and `/mcp` behind the token (only `/login`, `/api/login` and static assets are public); `/mcp` must stay disabled without a token.
- Run history files and the run API must never contain API keys or webhook URLs. Budget caps are enforced in `budget.ts` on the server, never only in the browser.

## Tests and checks

- `npm run pipeline:test` runs `scripts/pipeline-selftest.ts` in this directory. That file is the test runner/registry; domain suites are registered from neighboring `*-selftest.ts` files, while core API and runner coverage remains in the entry file.
- `npm run test:browser` runs Playwright flows in `tests/browser/`; these cover user-visible persistence, editor, chat, and file-input behavior.
- Before and after behavior changes, run `npm run typecheck`, `npm run lint`, `npm run pipeline:test`, `npm run build`, and (for UI changes) `npm run test:browser`. See [`CONTRIBUTING.md`](../CONTRIBUTING.md) for the browser executable setup (`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`).
- For a refactor, keep each extraction behavior-preserving and separately verifiable. Change one boundary at a time; do not combine structural cleanup with a feature change.

## Where to start

| Change | Start here |
| --- | --- |
| Workspace schema, save/restore, conversations | `components/pipeline/studio-state.ts`, `useStudioPersistence.ts`, then `PipelineStudio.tsx` |
| Graph validation, execution, providers, request security | `lib/pipeline/` and `app/api/pipeline/route.ts` |
| Chat, pipeline binding, file attachment | `ChatView.tsx`, `ChatContextInspector.tsx`, `PipelineStudio.tsx` (`sendMessage`), `studio-state.ts`, `file-input.ts` |
| Graph editor UI | `PipelineEditorView.tsx`, `PipelineCanvas.tsx`, `PipelineInspector.tsx`, `BlockInspector.tsx` (block settings), `BlockPalette.tsx`, `CustomBlockLibrary.tsx`, dialogs |
| Pipeline library, sharing, publishing | `PipelineLibrary.tsx`, `usePipelineSharing.ts`, `pipeline-file.ts`, `pipeline-pack.ts` |
| Studio layout and shared state | `PipelineStudio.tsx`, `studio-helpers.ts`, `feature-flags.ts`, `SettingsView.tsx`, `RunsView.tsx` |
| Run metrics (client-side last-run summary) | `run-stats.ts`, `useRunStats.ts`, related self-tests |
| Background runs, budgets, run history | `lib/pipeline/jobs.ts`, `lib/pipeline/checkpoint.ts`, `lib/pipeline/budget.ts`, `background-run.ts`, `useBackgroundRuns.ts`, `run-request.ts`, `RunHistory.tsx`, `jobs-selftest.ts`, `resume-selftest.ts`, `budget-selftest.ts`, `tests/browser/background-run.spec.ts` |
| Server mode: sign-in, network MCP, library | `proxy.ts`, `lib/server/auth.ts`, `app/login`, `app/api/login`, `app/mcp/route.ts`, `lib/server/hub.ts`, `deploy/proxmox/`, `docs/mini-pc.md` |
| Agent integrations (Claude Code, OpenCode) | `integrations/claude-code`, `integrations/opencode`; both bundle the server from `npm run plugin:build` |
| Headless CLI and MCP server | `cli/`, `docs/cli-and-mcp.md`, `cli-selftest.ts`, `mcp-selftest.ts` |
| Download formats and artifact rendering | `file-export/`, `OutputExports.tsx`, export self-tests |
