# Checklist

Remaining work. Delete this folder once everything is done.

## Done (merged into the PR branch)
- Native Anthropic and Gemini providers (custom base URLs, paginated model lists), Web search and Fetch page blocks, resumable interrupted runs.
- Autosave, pipeline tabs, stars and search, share codes, pipeline descriptions and example inputs.
- Server mode: Proxmox install/update scripts, systemd, access-token sign-in, HTTP MCP at /mcp, Publish to agents, scheduled runs, optional bundled SearXNG (`--with-searxng`).
- Built-in web research on Model blocks; Agent block merged into the Model block (Tools section).
- Claude Code and OpenCode integrations (`integrations/`).
- Workspace backup and restore; mobile layout pass; PipelineStudio split into views, inspectors, sidebar sections and hooks; templates hidden behind `NEXT_PUBLIC_WHITTLE_TEMPLATES`.
- Security review (Nov 30) and fixes: block keys bound to hosts, DNS-rebinding guard, share-code/fence parsing, MCP ceilings, server-checked session expiry.
- Second full review (Nov 30, four parallel reviews: server, engine, browser app, CLI/integrations/deploy/docs) and fixes; see CHANGELOG "Fixed" and the "Review 2" commits. Regression tests in `web/scripts/review-two-selftest.ts`.
- License: MIT.

## Checked here without real providers (Nov 30)
- Server mode end to end on a local `next start` with `WHITTLE_ACCESS_TOKEN`: pages redirect to /login, wrong token refused, right token signs in, API and `/mcp` return 401 without the token; a real MCP client (SDK, Streamable HTTP, Bearer token) lists all 7 tools, saves a pipeline (and refuses to overwrite it), lists, validates, gets it as Markdown, and starts a run that lands in the shared run history. Real provider calls could not be made from the sandbox.

## Needs you
- [ ] Manual checks in `web/docs/manual-testing.md` (real providers and services, mini PC install, Claude Code and OpenCode connections, schedules, web research).
- [ ] Try the OpenCode integration on a machine with OpenCode installed.
- [ ] Decide: icons. Resizing removed the embedded "AI-generated" provenance metadata; restore it if you want it kept.
- [ ] Push the `v0.2.0` tag from your machine.
- [ ] When ready: merge the PR, then bump to 0.3.0 (CHANGELOG "Unreleased" is ready).

## 0.3.0 release test (real use, not automated)
Already tried for real: Windows web app, add model, export, share codes, Claude Code plugin (install, list, fix/save, run with API key), Ubuntu mini PC install and sign-in.

Must test (needs the waiting commits pushed for the last four):
- [x] Mini PC web app: chat reply from a model
- [ ] Publish to agents, then Open from agents lists it
- [ ] Claude Code plugin update; "list my Whittle pipelines"; "run Pipeline 2"
- [ ] "run Pipeline 2 with Claude" (subscription mode)
- [ ] Claude builds a small pipeline; the Open in Whittle link opens it
- [ ] Network MCP: Claude Code on the laptop connected to the mini PC

Quick click-through in the web app (about 10 minutes):
- [x] Autosave, tabs, stars, search
- [x] Undo and redo (Ctrl+Shift+Z)
- [x] Copy as text, Paste pipeline, encrypted share code
- [x] Settings: workspace backup and restore
- [ ] Background run: start a pipeline chat, close the tab, reopen; Runs tab shows it
- [x] Run limits: set a model-call limit of 1 and see "Limit reached"
- [x] whittle doctor on the mini PC

Results so far (Dec 6, mini PC): chat, autosave, tabs, stars, search, undo/redo, Copy as text/Paste, encrypted share code, backup, run limits, whittle doctor and Publish to agents pass. Background run (test 8) fails.
Fix later:
- [ ] Background run failed: after closing and reopening the tab, the chat only offered "Retry last message" (no reply delivered). Check the Runs tab entry and server log (`journalctl -u whittle`).
- [ ] Failed messages should be removed from the chat automatically instead of staying with a Retry button.
- [x] Remove password-encrypted share codes (owner: not needed); keep plain WHITTLE1. codes.

- [ ] Loops (check/condition fail edges that retry): rework how they behave, make them easier to build and understand in the editor, and easier to test (details from the owner to collect).
- [x] Simplify the UI (first pass done Dec 6; ideas were: one Share menu for the seven sharing buttons, hide custom blocks and blueprints behind More, cleaner block cards).

- [ ] Review `npm audit` warnings (12 reported on Dec 6: 7 moderate, 3 high, 2 critical); update only what is safe, never `npm audit fix --force`.

Can ship as untested: OpenCode, schedules, webhooks, SearXNG/Brave web research, native Anthropic/Gemini, headless CLI.

Release: bump to 0.3.0, move CHANGELOG Unreleased to 0.3.0, merge into main, tag v0.3.0 (each step with the owner's OK).

## Next up (Dec 2)
- [ ] Test **Run with Claude** (subscription mode) on the laptop: update the plugin, Publish Pipeline 2, ask Claude Code "run Pipeline 2 with Claude".
- [ ] Test the OpenCode integration on Windows (manual setup).
- [ ] Try other agent software (Hermes Agent, others) against the `whittle` MCP server.
- [ ] UI changes (to be listed).
- [ ] Later: Android phone as SMS gateway for notifications; Claude Code on the mini PC once it has network (Wi-Fi via USB-stick wpasupplicant).
- [ ] Later: "Claude model" picker on blocks in the app.
- [ ] Try a 24/7 assistant (OpenClaw or Hermes Agent) on the laptop in alert-only mode: watch email/tickets, message you with a plan, call Whittle pipelines through MCP; later on the mini PC.
- [ ] Test "Open in Whittle" links and **Open from agents** with a pipeline Claude Code builds.

## Known issues
- A run's checkpoint is rewritten after every block (whole state each time); fine at current limits, worth revisiting for very large fan-outs.
- MCP progress notifications during `wait: true` are not covered by automated tests (manual check in `web/docs/manual-testing.md`).
- `--with-searxng` and real SearXNG/Brave calls are untested outside fixtures.

## Later ideas
- Turn templates and the pipeline generator back on (and add a Web research starter) once wanted.
- Split `integrations/` into separate repos if wanted.
- Stricter systemd sandboxing on Proxmox if the container allows it.

## Checks
From `web/`: `npm run typecheck`, `npm run lint`, `npm run pipeline:test`, `npm run cli:build`, `npm run build`, then browser tests (`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/opt/pw-browsers/chromium npx playwright test --trace off` in the cloud container). Revert `web/next-env.d.ts` if `next` rewrites it. Rebuild the integration bundles with `npm run plugin:build` after engine changes. From the repo root: `claude plugin validate .` and `claude plugin validate integrations/claude-code`.
