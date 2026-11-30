# Next session checklist

Work in progress saved when the last session stopped. The three patches are UNFINISHED and UNTESTED changes from subagents that were cut off; they apply on top of commit 3a0ab2f. Delete this folder once they are merged or dropped.

## Pick up the unfinished features
- [ ] **Native Anthropic and Gemini providers** (`wip/native-providers.patch`): per-model `api` field, new `lib/pipeline/provider-native.ts`, model dialog presets, key variables `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`/`GOOGLE_API_KEY`. Finish: tool-call mapping, discovery, tests against a loopback fixture, docs (remove the "not native" limitation in `web/README.md`).
- [ ] **Web search and Fetch page blocks** (`wip/web-search-fetch.patch`): new `lib/pipeline/web.ts`, custom block kinds `search` (SearXNG, Brave) and `fetch`. Finish: dialog UI, block marks, redirect re-validation, HTML-to-text, tests, docs, optional "Web research" blueprint.
- [ ] **Resume interrupted runs** (`wip/resume-runs.patch`): new `lib/pipeline/checkpoint.ts`, runner `onCheckpoint`/`resumeFrom`, RunManager `resume`, budget initial spend. Finish: `run-resume` API mode, client auto-resume in `resumePendingRun` and a Resume button in the Runs tab, tests (resume equivalence, tampered snapshot, restart simulation), docs.
- Apply with `git apply --3way wip/<name>.patch`, then run every check below.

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
