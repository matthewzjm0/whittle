#!/usr/bin/env bash
# Installs Whittle as a service in a Debian 12 / Ubuntu 24.04 container or VM (for example a Proxmox LXC).
# Run as root inside the container:   bash install.sh [--branch main] [--port 3000] [--repo URL] [--with-searxng]
# Re-running it is safe: it updates the code and keeps your settings, token, pipelines and run history.
# --with-searxng also installs a private SearXNG on 127.0.0.1:8888 for Model blocks' web research.
# Set DRY_RUN=1 to print what it would do without changing anything.
set -euo pipefail

REPO="https://github.com/matthewzjm0/whittle"
BRANCH="main"
PORT="3000"
WITH_SEARXNG=0
need_value() { [ $# -ge 2 ] && [ -n "$2" ] || { echo "$1 needs a value." >&2; exit 2; }; }
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) need_value "$@"; REPO="$2"; shift 2 ;;
    --branch) need_value "$@"; BRANCH="$2"; shift 2 ;;
    --port) need_value "$@"; PORT="$2"; shift 2 ;;
    --with-searxng) WITH_SEARXNG=1; shift ;;
    -h|--help) sed -n 2,6p "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
case "$PORT" in ''|*[!0-9]*) echo "--port must be a number." >&2; exit 2 ;; esac
case "$BRANCH" in -*) echo "Not a valid branch name: $BRANCH" >&2; exit 2 ;; esac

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

git check-ref-format --branch "$BRANCH" >/dev/null 2>&1 || { echo "Not a valid branch name: $BRANCH" >&2; exit 2; }
say "Fetching Whittle ($BRANCH)"
if [ -d "$APP_DIR/.git" ]; then
  # Re-run: the checkout keeps its origin; --repo only applies to a new install.
  as_whittle git -C "$APP_DIR" fetch --depth 1 origin "$BRANCH"
  as_whittle git -C "$APP_DIR" checkout -q -B "$BRANCH" FETCH_HEAD
else
  run mkdir -p "$APP_DIR" && run chown whittle:whittle "$APP_DIR"
  as_whittle git clone -q --depth 1 --branch "$BRANCH" "$REPO" "$APP_DIR"
fi

say "Building (this takes a few minutes)"
# The build replaces node_modules and .next, which a running server uses: stop it first (started again below).
if systemctl is-active --quiet whittle 2>/dev/null; then run systemctl stop whittle; fi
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

# Keys for runs started by agents through MCP and by schedules (the web app sends its own keys from the browser).
# OPENROUTER_API_KEY=
# OPENAI_API_KEY=
# ANTHROPIC_API_KEY=
# GEMINI_API_KEY=
# DEEPSEEK_API_KEY=

# Defaults and ceilings for agent-started runs: used when the agent sets none, and the most it may ask for.
# WHITTLE_MCP_MAX_CALLS=50
# WHITTLE_MCP_MAX_TIME=30m
# WHITTLE_MCP_MAX_COST=2

# Opt-in, trusted machines only. To turn one on, delete the "# " at the start of its line.
# (Comments must be on their own lines: text after a value becomes part of the value.)
# Local model servers or a SearXNG on this machine:
# PIPELINE_ALLOW_LOOPBACK=true

# Web research for Model blocks when the browser sends no setting, and for agent-started runs.
# (install.sh --with-searxng fills these in.) Keys only here, never in pipelines.
# Provider: searxng or brave.
# WHITTLE_SEARCH_PROVIDER=searxng
# WHITTLE_SEARXNG_URL=http://127.0.0.1:8888
# WHITTLE_BRAVE_KEY=

# File tools (Agent blocks, Model blocks with workspace files) for agent-started runs:
# WHITTLE_ALLOW_AGENT_TOOLS=true
# run_command for those blocks. NOT a sandbox:
# PIPELINE_ALLOW_COMMANDS=true
CONF
    chown root:whittle "$ENV_FILE"; chmod 640 "$ENV_FILE"
  fi
else
  say "Keeping existing $ENV_FILE"
fi

# Sets KEY=VALUE in the env file, replacing an existing (or commented-out) line for KEY.
set_env() {
  if [ "${DRY_RUN:-}" = 1 ]; then echo "+ set $1=$2 in $ENV_FILE"; return; fi
  if grep -qE "^#? *$1=" "$ENV_FILE"; then sed -i -E "s|^#? *$1=.*|$1=$2|" "$ENV_FILE"; else printf '%s=%s\n' "$1" "$2" >> "$ENV_FILE"; fi
}

if [ "$WITH_SEARXNG" = 1 ]; then
  # Official "step by step" SearXNG install (Python virtualenv from the upstream repository),
  # served by its built-in web server on loopback only. Single user, this machine only.
  SX_HOME=/usr/local/searxng
  SX_SRC=$SX_HOME/searxng-src
  SX_VENV=$SX_HOME/searx-pyenv
  SX_SETTINGS=/etc/searxng/settings.yml
  SX_UNIT=/etc/systemd/system/searxng.service
  say "Installing SearXNG on 127.0.0.1:8888"
  run env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3-dev python3-babel python3-venv \
    git build-essential libxslt-dev zlib1g-dev libffi-dev libssl-dev
  id searxng >/dev/null 2>&1 || run useradd --system --shell /usr/sbin/nologin --home-dir "$SX_HOME" --create-home searxng
  run mkdir -p "$SX_HOME" /etc/searxng
  run chown -R searxng:searxng "$SX_HOME"
  if [ -d "$SX_SRC/.git" ]; then
    run runuser -u searxng -- git -C "$SX_SRC" pull -q --ff-only
  else
    run runuser -u searxng -- git clone -q --depth 1 https://github.com/searxng/searxng "$SX_SRC"
  fi
  [ -d "$SX_VENV" ] || run runuser -u searxng -- python3 -m venv "$SX_VENV"
  run runuser -u searxng -- "$SX_VENV/bin/pip" install -q -U pip setuptools wheel pyyaml msgspec
  run runuser -u searxng -- bash -c "cd '$SX_SRC' && '$SX_VENV/bin/pip' install -q --use-pep517 --no-build-isolation -e ."
  if [ -f "$SX_SETTINGS" ]; then
    say "Keeping existing $SX_SETTINGS"
  elif [ "${DRY_RUN:-}" = 1 ]; then echo "+ write $SX_SETTINGS (json format on, bound to 127.0.0.1:8888)"; else
    SX_SECRET="$(openssl rand -hex 32)"
    umask 027
    cat > "$SX_SETTINGS" <<SXCONF
# SearXNG for Whittle's web research. Restart after editing:  systemctl restart searxng
use_default_settings: true
general:
  instance_name: "Whittle search"
server:
  secret_key: "$SX_SECRET"
  bind_address: "127.0.0.1"
  port: 8888
  limiter: false
  image_proxy: false
search:
  # Whittle calls /search?format=json; html keeps the normal web page working too.
  formats:
    - html
    - json
SXCONF
    chown root:searxng "$SX_SETTINGS"; chmod 640 "$SX_SETTINGS"
  fi
  if [ "${DRY_RUN:-}" = 1 ]; then echo "+ write $SX_UNIT"; else
    cat > "$SX_UNIT" <<SXUNIT
[Unit]
Description=SearXNG (local search for Whittle)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=searxng
Group=searxng
WorkingDirectory=$SX_SRC
Environment=SEARXNG_SETTINGS_PATH=$SX_SETTINGS
ExecStart=$SX_VENV/bin/python -m searx.webapp
Restart=on-failure
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
SXUNIT
  fi
  run systemctl daemon-reload
  run systemctl enable --now searxng
  run systemctl restart searxng
  say "Pointing Whittle at the local SearXNG"
  set_env WHITTLE_SEARCH_PROVIDER searxng
  set_env WHITTLE_SEARXNG_URL http://127.0.0.1:8888
  # Loopback is needed to reach SearXNG on 127.0.0.1. Tradeoff: it also lets model, HTTP API and
  # Fetch page blocks call services on this machine, so keep the server on a trusted network.
  set_env PIPELINE_ALLOW_LOOPBACK true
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

ADDR="$( (hostname -I 2>/dev/null || true) | awk '{print $1}')"
# On a re-run the port comes from the existing settings file, not --port.
if [ "${DRY_RUN:-}" != 1 ] && [ -f "$ENV_FILE" ]; then
  PORT="$(sed -n 's/^PORT=\([0-9][0-9]*\)$/\1/p' "$ENV_FILE" | tail -n 1)"; PORT="${PORT:-3000}"
fi
say "Done"
cat <<DONE
Open:          http://${ADDR:-<container-ip>}:$PORT
Access token:  grep WHITTLE_ACCESS_TOKEN $ENV_FILE
MCP endpoint:  http://${ADDR:-<container-ip>}:$PORT/mcp   (send "Authorization: Bearer <token>")
Logs:          journalctl -u whittle -f
Data:          $DATA_DIR (back this up)
$( [ "$WITH_SEARXNG" = 1 ] && echo "Web research:  SearXNG on http://127.0.0.1:8888 (journalctl -u searxng -f); Model blocks use it by default" )

Keep it on your home network. Do not port-forward it to the internet; use a VPN such as Tailscale for remote access.
DONE
