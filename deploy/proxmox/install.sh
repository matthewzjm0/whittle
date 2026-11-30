#!/usr/bin/env bash
# Installs Whittle as a service in a Debian 12 / Ubuntu 24.04 container or VM (for example a Proxmox LXC).
# Run as root inside the container:   bash install.sh [--branch main] [--port 3000] [--repo URL]
# Re-running it is safe: it updates the code and keeps your settings, token, pipelines and run history.
# Set DRY_RUN=1 to print what it would do without changing anything.
set -euo pipefail

REPO="https://github.com/matthewzjm0/whittle"
BRANCH="main"
PORT="3000"
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --branch) BRANCH="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    -h|--help) sed -n 2,5p "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
case "$PORT" in ''|*[!0-9]*) echo "--port must be a number." >&2; exit 2 ;; esac

APP_DIR=/opt/whittle
DATA_DIR=/var/lib/whittle
ENV_FILE=/etc/whittle/whittle.env
UNIT=/etc/systemd/system/whittle.service

run() { if [ "${DRY_RUN:-}" = 1 ]; then echo "+ $*"; else "$@"; fi; }
as_whittle() { run runuser -u whittle -- "$@"; }
say() { printf '\n==> %s\n' "$*"; }

if [ "${DRY_RUN:-}" != 1 ] && [ "$(id -u)" -ne 0 ]; then echo "Run this as root inside the container." >&2; exit 1; fi

say "Installing system packages"
run apt-get update -qq
run env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ca-certificates curl git openssl

node_ok() { command -v node >/dev/null && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)'; }
if ! node_ok; then
  say "Installing Node.js 22 from NodeSource"
  run bash -c 'curl -fsSL https://deb.nodesource.com/setup_22.x | bash -'
  run env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs
fi

say "Creating the whittle user and folders"
id whittle >/dev/null 2>&1 || run useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin whittle
run mkdir -p "$DATA_DIR/pipelines" "$DATA_DIR/runs" "$DATA_DIR/workspace" /etc/whittle
run chown -R whittle:whittle "$DATA_DIR"
run chmod 750 "$DATA_DIR"

say "Fetching Whittle ($BRANCH)"
if [ -d "$APP_DIR/.git" ]; then
  as_whittle git -C "$APP_DIR" fetch --depth 1 origin "$BRANCH"
  as_whittle git -C "$APP_DIR" checkout -q -B "$BRANCH" FETCH_HEAD
else
  run mkdir -p "$APP_DIR" && run chown whittle:whittle "$APP_DIR"
  as_whittle git clone -q --depth 1 --branch "$BRANCH" "$REPO" "$APP_DIR"
fi

say "Building (this takes a few minutes)"
as_whittle bash -c "cd '$APP_DIR/web' && npm ci --no-audit --no-fund && npm run build"

if [ ! -f "$ENV_FILE" ]; then
  say "Creating $ENV_FILE with a new access token"
  TOKEN="$( [ "${DRY_RUN:-}" = 1 ] && echo '<generated>' || openssl rand -hex 24 )"
  if [ "${DRY_RUN:-}" = 1 ]; then echo "+ write $ENV_FILE"; else
    umask 027
    cat > "$ENV_FILE" <<CONF
# Whittle server settings. Restart after editing:  systemctl restart whittle
PORT=$PORT
# Everyone (browsers and agents) needs this token. Keep it secret; change it to sign everyone out.
WHITTLE_ACCESS_TOKEN=$TOKEN
WHITTLE_PIPELINES_DIR=$DATA_DIR/pipelines
PIPELINE_RUNS_DIR=$DATA_DIR/runs
PIPELINE_WORKSPACE=$DATA_DIR/workspace

# Keys for runs started by agents through MCP (the web app sends its own keys from the browser).
# OPENROUTER_API_KEY=
# OPENAI_API_KEY=
# ANTHROPIC_API_KEY=
# GEMINI_API_KEY=
# DEEPSEEK_API_KEY=

# Limits for agent-started runs when the agent sets none.
# WHITTLE_MCP_MAX_CALLS=50
# WHITTLE_MCP_MAX_TIME=30m
# WHITTLE_MCP_MAX_COST=2

# Opt-in, trusted machines only:
# PIPELINE_ALLOW_LOOPBACK=true     # local model servers or a SearXNG on this machine
# WHITTLE_ALLOW_AGENT_TOOLS=true   # Agent blocks for agent-started runs (file tools in the workspace)
# PIPELINE_ALLOW_COMMANDS=true     # Agent run_command; NOT a sandbox
CONF
    chown root:whittle "$ENV_FILE"; chmod 640 "$ENV_FILE"
  fi
else
  say "Keeping existing $ENV_FILE"
fi

say "Installing the systemd service"
if [ "${DRY_RUN:-}" = 1 ]; then echo "+ write $UNIT"; else
  cat > "$UNIT" <<UNITFILE
[Unit]
Description=Whittle pipeline server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=whittle
Group=whittle
WorkingDirectory=$APP_DIR/web
EnvironmentFile=$ENV_FILE
Environment=NODE_ENV=production
Environment=HOME=$DATA_DIR
ExecStart=/usr/bin/env node $APP_DIR/web/node_modules/next/dist/bin/next start -H 0.0.0.0 -p \${PORT}
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
# Stricter sandboxing. Uncomment if it starts cleanly in your container (some unprivileged LXCs refuse it):
# ProtectSystem=strict
# ReadWritePaths=$DATA_DIR $APP_DIR/web/.next
# PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNITFILE
fi
run systemctl daemon-reload
run systemctl enable --now whittle
run systemctl restart whittle

ADDR="$(hostname -I 2>/dev/null | awk '{print $1}')"
say "Done"
cat <<DONE
Open:          http://${ADDR:-<container-ip>}:$PORT
Access token:  grep WHITTLE_ACCESS_TOKEN $ENV_FILE
MCP endpoint:  http://${ADDR:-<container-ip>}:$PORT/mcp   (send "Authorization: Bearer <token>")
Logs:          journalctl -u whittle -f
Data:          $DATA_DIR (back this up)

Keep it on your home network. Do not port-forward it to the internet; use a VPN such as Tailscale for remote access.
DONE
