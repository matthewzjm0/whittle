# Manual testing checklist

Automated tests cover the logic with fake models and local stand-in servers. These checks need real keys, real services or a real machine, so they have never been run. Work top to bottom; each line says what to do and what should happen.

Setup: `cd web && npm install && npm run build && npm start`, open `http://localhost:3000/builder`. Keep a small budget: set **Settings → Run cost limit** to about $0.50 and **Run model-call limit** to 20 before testing runs.

## 1. Models (real providers)
- [ ] **OpenRouter:** Add model → OpenRouter → paste key → the model list loads → pick a cheap model → chat directly → you get a reply and a cost.
- [ ] **Anthropic (native):** Add model → Anthropic (Claude) → key → list loads → direct chat works and shows tokens.
- [ ] **Gemini (native):** Add model → Google Gemini → key → list loads (only text models) → direct chat works.
- [ ] **Model block with Workspace files** (Inspector → Tools) on Anthropic and on Gemini: a small pipeline that writes a file in `.pipeline-workspace` finishes and the file exists.
- [ ] **Wrong key** on each provider: a short, clear error; the key never appears in the error.
- [ ] **Local model** (optional): Ollama or LM Studio as OpenAI-compatible with `PIPELINE_ALLOW_LOOPBACK=true` works; without it, a clear "loopback disabled" error.

## 2. Pipelines: editing, autosave, tabs, stars, search
- [ ] Rename a pipeline, wait ~1 second: the "(unsaved)" mark and the tab dot disappear.
- [ ] Edit, then immediately click another pipeline: the edit is kept and saved.
- [ ] Turn **Autosave pipelines** off in Settings: edits stay "(unsaved)" until Save; Chat refuses to run it.
- [ ] Open several pipelines: each becomes a tab; close tabs with ×; reload: the same tabs come back.
- [ ] Star two pipelines: they move to the top; the ★ filter shows only them.
- [ ] Search by a word that is only in a block's instructions: that pipeline is found.

## 3. Sharing
- [ ] **Export pipeline** → open the `.whittle.json` → no API key inside.
- [ ] **Import** that file in a private window: models arrive without keys and the pipeline is "(unsaved)".
- [ ] **Copy as text** → paste into a note: readable steps; paste it back with **Paste pipeline** (with extra chat text around it): imports.
- [ ] **Share code** without a password → paste it: imports.
- [ ] **Share code** with a password → paste with the wrong password: "Wrong password"; with the right one: imports.
- [ ] Put a fake key (`sk-test1234567890abcdef`) in a prompt → Export and Copy as text are refused.

## 4. Web blocks
- [ ] **Fetch page** on a normal article URL: title, final URL and readable text; no scripts or menus.
- [ ] Fetch a URL that redirects (e.g. `http`→`https` or a short link): follows up to 3 redirects.
- [ ] Fetch `https://localhost` or a `192.168.x.x` address: blocked.
- [ ] **Web search (Brave):** with a Brave Search API key in the block: numbered results with links.
- [ ] **Web search (SearXNG):** with your own SearXNG (JSON format enabled; `PIPELINE_ALLOW_LOOPBACK=true` if on the same machine): results appear.
- [ ] Search → Fetch page → model summary pipeline: a sensible summary of the top result.

## 5. Background runs, limits, resume
- [ ] Start a pipeline chat, close the tab, reopen after it would have finished: the reply is there.
- [ ] Reload mid-run: "Reconnected…" and the reply arrives.
- [ ] **Stop** mid-run: stops on the server (Runs tab shows Stopped) and no more calls are made.
- [ ] **Limits:** a model-call limit of 1 on a 2-model pipeline stops with "Limit reached"; a time limit of 1 minute on a slow run stops it.
- [ ] **Cost limit** with a model that reports no cost and has no prices set: stops at the first call with a clear message.
- [ ] **Webhook:** set an ntfy.sh topic URL (`https://ntfy.sh/<random-topic>`): a notification arrives when a run finishes.
- [ ] **Browser notification:** enable it, start a run, switch to another tab: a notification appears when it finishes.
- [ ] **Resume after restart:** start a multi-step run, stop the server (Ctrl+C) after the first block, start it again, reopen the chat: it resumes from the next block and finishes (the Runs tab showed "Interrupted · resumable" in between).
- [ ] Edit the pipeline while it is interrupted, then reopen: the resume is refused with a clear "retry" message.
- [ ] **Runs tab:** status, duration, calls and cost look right; Copy output, Open conversation and Delete work.

## 6. CLI and MCP (laptop or mini PC)
- [ ] `npm run cli:build`, then `OPENROUTER_API_KEY=… npm run whittle -- run my.whittle.json --input "hello" --max-calls 5`: output printed; exit code 0.
- [ ] Same with `--json`: event lines and a summary.
- [ ] `--max-time 5s` on a slow pipeline: stops with exit code 3.
- [ ] `whittle validate` on a file whose model has no key set: warns which variable to set.
- [ ] Run a pasted share code saved as a `.txt` file: works.

## 7. Claude Code plugin
- [ ] In Claude Code: `/plugin marketplace add matthewzjm0/whittle` (or the local repo path), then `/plugin install whittle@whittle`, restart.
- [ ] Ask Claude "list my Whittle pipelines": it uses `list_pipelines` (folder `~/.whittle/pipelines`).
- [ ] Paste a "Copy as text" pipeline and ask Claude to save and run it: it calls `save_pipeline`, validates, sets limits and reports cost.
- [ ] Ask for `get_pipeline` of one: you get shareable text back.
- [ ] Without keys in the environment: Claude tells you which variable to set instead of asking for the key in chat.

## 8. Mini PC / server setup (`web/docs/mini-pc.md`)
- [ ] `deploy/proxmox/install.sh` in a fresh Debian 12 LXC finishes; `systemctl status whittle` is active (if it fails to start, check `journalctl -u whittle`).
- [ ] From the laptop, `http://<mini-pc>:3000` shows the sign-in page; the token from `/etc/whittle/whittle.env` signs in; a wrong token is refused.
- [ ] Background runs keep going with the laptop closed; reboot the container: history is still there and interrupted runs are resumable.
- [ ] **Publish to agents** on a pipeline, then from Claude Code (`claude mcp add --transport http ...`) ask to list and run it: the run appears in the Runs tab.
- [ ] Same from OpenCode with the remote config in `web/docs/mini-pc.md` (the `mcp` → `whittle` shape, no `servers` level).
- [ ] A long `run_pipeline` with `wait: true` from OpenCode returns a `run_id` within about 45 seconds instead of timing out, and `get_run` then shows the result.
- [ ] `curl http://<mini-pc>:3000/mcp` without the token returns 401.
- [ ] `node /opt/whittle/integrations/claude-code/dist/whittle.cjs doctor` (as root) lists the setup with no ✗; break something on purpose (stop searxng, add a comment after a value) and it explains the problem.
- [ ] `update.sh` updates and restarts; settings and token are kept. After installing with `--branch <name>`, `update.sh` stays on that branch.
- [ ] Uncomment `PIPELINE_ALLOW_LOOPBACK=true` in `whittle.env` by deleting the leading `# ` only, restart: a local model server works.

## 9. Phone and accessibility spot checks
- [ ] Open Chat, Pipelines, Runs and Settings on a phone: no sideways scrolling; buttons are tappable.
- [ ] Tab through the Pipelines sidebar with the keyboard: tabs, stars, search and buttons are reachable and labelled.
