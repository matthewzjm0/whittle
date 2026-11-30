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

## Needs you
- [ ] Manual checks in `web/docs/manual-testing.md` (real providers and services, mini PC install, Claude Code and OpenCode connections, schedules, web research).
- [ ] Try the OpenCode integration on a machine with OpenCode installed.
- [ ] Decide: icons. Resizing removed the embedded "AI-generated" provenance metadata; restore it if you want it kept.
- [ ] Push the `v0.2.0` tag from your machine.
- [ ] When ready: merge the PR, then bump to 0.3.0 (CHANGELOG "Unreleased" is ready).

## Known issues
- A loop that can be entered at two blocks (two parallel branches joining inside a retry loop) still ends in a join error when the retry re-runs only one branch. It is now the same whatever order the edges are stored in.
- Undo has no redo.
- Pressing Stop while a background run is still starting can show a false "could not be stopped" message (the run is stopped anyway). If starting a background run fails with a network error after the server accepted it, the reply never reaches the chat (it is in the Runs tab).
- The run completion webhook URL is kept in browser storage and in workspace backups (the server treats webhook URLs as secrets).
- The generic `WHITTLE_API_KEY` / `WHITTLE_KEY_*` keys are sent to any loopback port a pipeline names (CLI/MCP). Fine on a single-user machine; consider requiring `WHITTLE_KEY_HOSTS=localhost` explicitly.
- Streamed (non-background) runs have no default time limit; background runs and agent runs do.
- A run's checkpoint is rewritten after every block (whole state each time); fine at current limits, worth revisiting for very large fan-outs.
- `.docx` attachments are unzipped without a size limit (only files you pick yourself).
- MCP progress notifications during `wait: true` are not covered by automated tests (manual check in `web/docs/manual-testing.md`).
- `tests/browser/playable-artifact.spec.ts` is occasionally flaky (sandboxed iframe timing); passes on re-run.
- `--with-searxng` and real SearXNG/Brave calls are untested outside fixtures.
- Model block web research turns on by server default when `WHITTLE_SEARCH_PROVIDER` is set, even if the browser chose none.

## Later ideas
- Turn templates and the pipeline generator back on (and add a Web research starter) once wanted.
- Split `integrations/` into separate repos if wanted.
- Stricter systemd sandboxing on Proxmox if the container allows it.

## Checks
From `web/`: `npm run typecheck`, `npm run lint`, `npm run pipeline:test`, `npm run cli:build`, `npm run build`, then browser tests (`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/opt/pw-browsers/chromium npx playwright test --trace off` in the cloud container). Revert `web/next-env.d.ts` if `next` rewrites it. Rebuild the integration bundles with `npm run plugin:build` after engine changes. From the repo root: `claude plugin validate .` and `claude plugin validate integrations/claude-code`.
