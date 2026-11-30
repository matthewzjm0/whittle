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
- License: MIT.

## Needs you
- [ ] Manual checks in `web/docs/manual-testing.md` (real providers and services, mini PC install, Claude Code and OpenCode connections, schedules, web research).
- [ ] Try the OpenCode integration on a machine with OpenCode installed.
- [ ] Decide: icons. Resizing removed the embedded "AI-generated" provenance metadata; restore it if you want it kept.
- [ ] Push the `v0.2.0` tag from your machine.
- [ ] When ready: merge the PR, then bump to 0.3.0 (CHANGELOG "Unreleased" is ready).

## Known issues
- `tests/browser/playable-artifact.spec.ts` is occasionally flaky (sandboxed iframe timing); passes on re-run.
- `--with-searxng` and real SearXNG/Brave calls are untested outside fixtures.
- Model block web research turns on by server default when `WHITTLE_SEARCH_PROVIDER` is set, even if the browser chose none.

## Later ideas
- Turn templates and the pipeline generator back on (and add a Web research starter) once wanted.
- Split `integrations/` into separate repos if wanted.
- Stricter systemd sandboxing on Proxmox if the container allows it.

## Checks
From `web/`: `npm run typecheck`, `npm run lint`, `npm run pipeline:test`, `npm run cli:build`, `npm run build`, then browser tests (`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/opt/pw-browsers/chromium npx playwright test --trace off` in the cloud container). Revert `web/next-env.d.ts` if `next` rewrites it. Rebuild the integration bundles with `npm run plugin:build` after engine changes. From the repo root: `claude plugin validate .` and `claude plugin validate integrations/claude-code`.
