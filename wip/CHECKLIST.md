# Next session checklist

Remaining work. Delete this folder once everything is done.

## Done
- [x] Native Anthropic and Gemini providers, Web search and Fetch page blocks, resumable interrupted runs (merged; 324 self-tests, 34 browser tests). Not yet tried against the real Anthropic, Gemini, Brave or SearXNG services.

- [x] Autosave, pipeline tabs, stars and search, share codes (merged).
- [ ] Run the manual checks in `web/docs/manual-testing.md` (real providers, services, restart, plugin, mini PC).

## In progress
- [x] Server mode on the mini PC: Proxmox install/update scripts, systemd, access token sign-in, HTTP MCP at /mcp, Publish to agents (`web/docs/mini-pc.md`). Not yet tried on real Proxmox.
- [x] Pipeline descriptions and example inputs (UI, files, MCP).
- [ ] Bundled SearXNG for built-in web research (with the web research item below).
- [ ] Built-in web research tools on model and agent blocks (search provider in Settings).
- [x] Claude Code and OpenCode integration folders (`integrations/`); split into separate repos later if wanted.
- [ ] Try the OpenCode integration on a machine with OpenCode installed (`integrations/opencode/install.sh`).
- Later: mobile layout, explainer page, README rewrite. Dropped: coding agent block.

## Then
- [ ] Rebuild the plugin bundle after engine changes: `cd web && npm run plugin:build`, commit both `integrations/*/dist/whittle.cjs`.
- [ ] Try the plugin locally: `/plugin marketplace add <path to repo>` then `/plugin install whittle@whittle`; ask Claude to save a pipeline from "Copy as text" and run it with limits.
- [ ] Decide: full workspace backup/restore (download every pipeline, chat and setting in one file, keys excluded).
- [ ] Decide: icons. Resizing removed the embedded "AI-generated" provenance metadata; restore if you want it kept.
- [ ] Push the `v0.2.0` tag from your machine (`git tag -a v0.2.0 e0fcb4d -m "v0.2.0"` then `git push origin v0.2.0`).
- [ ] When ready: open a PR from `claude/dreamy-mccarthy-ri6lny`, then bump to 0.3.0 (CHANGELOG "Unreleased" is ready).

## Checks
From `web/`: `npm run typecheck`, `npm run lint`, `npm run pipeline:test`, `npm run cli:build`, `npm run build`, then browser tests (`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/opt/pw-browsers/chromium npx playwright test --trace off` in the cloud container). Revert `web/next-env.d.ts` if `next` rewrites it. From the repo root: `claude plugin validate .` and `claude plugin validate integrations/claude-code`.
