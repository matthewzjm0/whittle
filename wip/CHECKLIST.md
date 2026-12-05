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
