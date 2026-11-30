# Next session checklist

Remaining work. `share-codes.patch` is unfinished and untested. Delete this folder once everything is merged or dropped.

## Done
- [x] Native Anthropic and Gemini providers, Web search and Fetch page blocks, resumable interrupted runs (merged; 324 self-tests, 34 browser tests). Not yet tried against the real Anthropic, Gemini, Brave or SearXNG services.

## Requested next: pipeline usability
- [ ] **Autosave pipelines** (Settings switch, on by default): debounce ~1s after user edits, mark saved. Imported/generated pipelines stay unsaved until edited or saved (review HTTP blocks first). Update the "chat refuses to send through an unsaved pipeline" browser test (turn autosave off there) and the ARCHITECTURE invariant.
- [ ] **Pipeline tabs**: open pipelines as tabs above the canvas (unsaved dot, close button), remembered in workspace state (`openPipelineIds`, max ~12, validated on restore).
- [ ] **Stars and search**: `starred` on SavedPipeline; starred sort first; search box filtering by name, block labels and prompts; optional quick-open popover in the tab strip.
- [ ] **Packed share codes** (started: `wip/share-codes.patch` has `pipeline-pack.ts` with bounded inflate and AES-GCM encryption, plus the import hook; no UI or tests yet): `WHITTLE1.<base64url(deflate(json))>` via fflate (already a dependency), accepted by Paste/Import/CLI/MCP; optional password encryption `WHITTLE1E.` (PBKDF2-SHA256 + AES-GCM via WebCrypto) with a password prompt on import. "Copy share code" button next to Copy as text.

## New feature: Coding agent block (after the three above)
- [ ] One "Coding agent" custom block with a backend setting: **Claude Code** (`claude -p`, can call skills such as `/code-review`, `/security-review`) or **OpenCode** (`opencode run`, any provider/model). Verify each CLI's current non-interactive flags and JSON output first.
- [ ] Shared behaviour: project folder (agent workspace), prompt, time and turn limits, counts toward run model-call limits, ends with a fixed JSON verdict (e.g. `{"important": 0, "findings": [...]}`) so Check blocks can branch on it.
- [ ] Safety: off unless `PIPELINE_ALLOW_CODING_AGENTS=true` (it edits files and runs commands; not a sandbox); locked to one folder; work on a branch/worktree and end with a diff, never auto-commit; detect installed agents and fail clearly when missing; confirm Anthropic terms for automated subscription use.
- [ ] Starter blueprint "Review and fix until clean": agent review → Check important = 0 → (fail) agent fix → loop, max 3 retries.

## Then
- [ ] Rebuild the plugin bundle after engine changes: `cd web && npm run plugin:build`, commit `plugin/dist/whittle.cjs`.
- [ ] Try the plugin locally: `/plugin marketplace add <path to repo>` then `/plugin install whittle@whittle`; ask Claude to save a pipeline from "Copy as text" and run it with limits.
- [ ] Decide: full workspace backup/restore (download every pipeline, chat and setting in one file, keys excluded).
- [ ] Decide: icons. Resizing removed the embedded "AI-generated" provenance metadata; restore if you want it kept.
- [ ] Push the `v0.2.0` tag from your machine (`git tag -a v0.2.0 e0fcb4d -m "v0.2.0"` then `git push origin v0.2.0`).
- [ ] When ready: open a PR from `claude/dreamy-mccarthy-ri6lny`, then bump to 0.3.0 (CHANGELOG "Unreleased" is ready).

## Checks
From `web/`: `npm run typecheck`, `npm run lint`, `npm run pipeline:test`, `npm run cli:build`, `npm run build`, then browser tests (`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/opt/pw-browsers/chromium npx playwright test --trace off` in the cloud container). Revert `web/next-env.d.ts` if `next` rewrites it. From the repo root: `claude plugin validate .` and `claude plugin validate plugin`.
