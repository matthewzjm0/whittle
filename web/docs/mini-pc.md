# Running Whittle on a mini PC (Proxmox)

Server mode runs Whittle on an always-on machine on your home network. The web app, background runs and the MCP endpoint all live there, so runs keep going with your laptop closed, and any agent on your network (Claude Code, OpenCode, or other MCP-capable software) can find and run your pipelines.

```
 laptop / phone browser ──► http://<mini-pc>:3000          web app (sign in with the access token)
 Claude Code / OpenCode ──► http://<mini-pc>:3000/mcp      MCP endpoint (Bearer token)
                              │
                              └─ Proxmox LXC: Whittle service, pipelines, run history in /var/lib/whittle
```

## 1. Create the container (Proxmox web UI)

1. **Create CT** → template **Debian 12** (or Ubuntu 24.04). Unprivileged is fine.
2. Resources: 2 cores, 2–4 GB RAM, 10 GB disk. Network: DHCP, then give it a fixed address in your router (DHCP reservation), or set a static IP.
3. Start it and open its **Console** (you are root).

## 2. Install

```bash
apt-get update && apt-get install -y git
```

```bash
git clone --depth 1 https://github.com/matthewzjm0/whittle /root/whittle-installer
```

```bash
bash /root/whittle-installer/deploy/proxmox/install.sh
```

To install another branch, add `--branch <branch-name>`; `update.sh` keeps following that branch. The script:
- installs Node.js 22 (from NodeSource) if needed, creates a `whittle` system user, clones Whittle to `/opt/whittle` and builds it;
- creates `/etc/whittle/whittle.env` with a random **access token** (readable only by root and the service);
- installs and starts the `whittle` systemd service on port 3000.

It prints the address and where the token is. Show the token with:

```bash
grep WHITTLE_ACCESS_TOKEN /etc/whittle/whittle.env
```

Open `http://<container-ip>:3000` on your laptop and sign in with the token. You stay signed in on that browser for 30 days.

### Optional: local web search (SearXNG)

Model blocks can search the web and read pages on their own (the `web_search` and `fetch_page` tools) once a search service is configured. To run a private SearXNG on the same container, add `--with-searxng`:

```bash
bash /root/whittle-installer/deploy/proxmox/install.sh --with-searxng
```

This follows SearXNG's official step-by-step install: it installs Python build packages, creates a `searxng` system user, clones SearXNG into `/usr/local/searxng/searxng-src` with a Python virtualenv, writes `/etc/searxng/settings.yml` (random secret, JSON format enabled, bound to `127.0.0.1:8888` only, rate limiter and image proxy off) and starts a `searxng` systemd service. It then sets these in `/etc/whittle/whittle.env`:

```
WHITTLE_SEARCH_PROVIDER=searxng
WHITTLE_SEARXNG_URL=http://127.0.0.1:8888
PIPELINE_ALLOW_LOOPBACK=true
```

**About `PIPELINE_ALLOW_LOOPBACK`:** Whittle blocks requests to its own machine by default, and SearXNG on `127.0.0.1` is such a request. Turning it on also lets model, HTTP API and Fetch page blocks (in any pipeline, including one an agent publishes) reach other services listening on this container's loopback. In a container that runs only Whittle and SearXNG that is a small risk; do not turn it on if other private services listen locally. LAN addresses stay blocked either way. If you prefer to keep loopback off, run SearXNG in its own small LXC with the official instructions (<https://docs.searxng.org/admin/installation.html>) behind HTTPS on a hostname, and set `WHITTLE_SEARXNG_URL` to that `https://` address instead.

SearXNG uses its built-in web server here, which is fine for one household on loopback. Re-running the script keeps your `settings.yml`. `DRY_RUN=1 bash install.sh --with-searxng` shows every step without changing anything. Logs: `journalctl -u searxng -f`. To use Brave Search instead, set `WHITTLE_SEARCH_PROVIDER=brave` and `WHITTLE_BRAVE_KEY=...` in `whittle.env`. In the web app, Settings → Web research → Search service decides for that browser's runs: **Server default** uses this server's search service, **Off** turns web research off, and SearXNG or Brave Search use your own.

## 3. Add keys for agent runs

The web app sends your model keys from the browser, as on a laptop. Runs started **by agents** through MCP use keys from the server instead. Edit `/etc/whittle/whittle.env`, uncomment the ones you need (for example `OPENROUTER_API_KEY=...`), then:

```bash
systemctl restart whittle
```

The same file holds the default limits for agent-started runs, which are also the most an agent may ask for (`WHITTLE_MCP_MAX_CALLS`, `WHITTLE_MCP_MAX_TIME`, `WHITTLE_MCP_MAX_COST`), and the opt-in switches (local model servers, file tools for agent runs). To turn a switch on, delete the `# ` at the start of its line; keep comments on their own lines.

## 4. Publish pipelines for agents

Agents see the pipelines in the server's library (`/var/lib/whittle/pipelines`), not the ones in your browser. In the web app, open a pipeline and choose **Publish to agents** from its **⋯** menu in the list. Publish again after editing. Agents can also save pipelines there themselves (`save_pipeline`), for example from a shared "Copy as text" message.

## 5. Connect your agent

Replace `<mini-pc>` with the container's address and keep the token out of files you share.

**Claude Code** (on your laptop):

```bash
claude mcp add --transport http whittle http://<mini-pc>:3000/mcp --header "Authorization: Bearer <token>"
```

For the skill that teaches Claude how to use Whittle, copy [`integrations/claude-code/skills/whittle`](../../integrations/claude-code/skills/whittle) to `~/.claude/skills/whittle`. Do not also install the local plugin's MCP server under the same name; use one or the other.

**OpenCode**: add to `~/.config/opencode/opencode.jsonc`, with `WHITTLE_TOKEN` set in the shell you start OpenCode from:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "whittle": {
      "type": "remote",
      "url": "http://<mini-pc>:3000/mcp",
      "oauth": false,
      "headers": { "Authorization": "Bearer {env:WHITTLE_TOKEN}" }
    }
  }
}
```

Copy [`integrations/opencode/skills/whittle`](../../integrations/opencode/skills/whittle) to `~/.config/opencode/skills/whittle` and the two files in [`integrations/opencode/commands`](../../integrations/opencode/commands) to `~/.config/opencode/commands/`.

**Other agent software**: anything that supports MCP over Streamable HTTP can connect to `http://<mini-pc>:3000/mcp` with the header `Authorization: Bearer <token>`.

Runs that agents start show up in the web app's **Runs** tab, with their cost and output.

## 6. Schedule runs (optional)

To run a pipeline every morning at 7, open the **Runs** tab → **Schedules** → **New schedule**, choose a pipeline from the server's library (publish it first), set the time, time zone, limits (model calls and time are required, cost is optional) and, if you like, a webhook to call when each run finishes. Scheduled runs use the keys in `/etc/whittle/whittle.env`, so add the keys the pipeline needs there first; a firing without them is skipped and the schedule shows why. **Run now** is a quick way to check.

- Schedules are stored in `/var/lib/whittle/schedules.json` (beside the run history; set `WHITTLE_SCHEDULES_FILE` in `whittle.env` to move it). It contains webhook URLs, so it is readable only by the `whittle` user; include it in backups.
- The scheduler runs inside the Whittle service and starts with it; the systemd service keeps it running. If the server was off at a scheduled time, the run happens once at startup if it was due within the last hour, otherwise it waits for the next time.
- A firing is skipped if the previous run of that schedule is still going.

## Everyday operations

| Task | Command (as root in the container) |
| --- | --- |
| Check the setup (keys, search, settings mistakes) | `node /opt/whittle/integrations/claude-code/dist/whittle.cjs doctor` |
| Status / logs | `systemctl status whittle` · `journalctl -u whittle -f` |
| Restart after editing settings | `systemctl restart whittle` |
| Update to the latest code | `bash /opt/whittle/deploy/proxmox/update.sh` (stops the service while it builds; if the build fails, it rebuilds and restarts the previous version) |
| Change the token (signs everyone out) | edit `WHITTLE_ACCESS_TOKEN` in `/etc/whittle/whittle.env`, restart, update your agents |
| Back up | `/var/lib/whittle` (pipelines, run history, schedules) and `/etc/whittle/whittle.env`; or Proxmox's container backup |

Updating restarts the service; background runs in progress come back as interrupted and can be resumed from the conversation or the Runs tab.

## Security, in short

- **Every page, API and the MCP endpoint need the token.** Without `WHITTLE_ACCESS_TOKEN` the app is a local tool and the MCP endpoint refuses to start.
- **Keep it on your home network.** Do not port-forward it. For access away from home, use a VPN such as Tailscale or WireGuard.
- Traffic on your LAN is plain HTTP. That is acceptable at home; for more, put a reverse proxy with HTTPS (for example Caddy) in front of it.
- Risky features stay off unless you turn them on in `whittle.env`: local endpoints, Agent tools for agent-started runs, and `run_command` (which is not a sandbox).
