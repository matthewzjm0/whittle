#!/usr/bin/env bash
# Updates an installed Whittle to the latest code on its branch and restarts it. Run as root.
# Settings, token, pipelines and run history are kept.  Usage: bash update.sh [--branch main]
set -euo pipefail
BRANCH="$(git -C /opt/whittle rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)"
[ "${1:-}" = "--branch" ] && BRANCH="$2"
[ "$(id -u)" -eq 0 ] || { echo "Run this as root." >&2; exit 1; }
[ -d /opt/whittle/.git ] || { echo "Whittle is not installed in /opt/whittle; run install.sh first." >&2; exit 1; }
runuser -u whittle -- git -C /opt/whittle fetch --depth 1 origin "$BRANCH"
runuser -u whittle -- git -C /opt/whittle checkout -q -B "$BRANCH" FETCH_HEAD
runuser -u whittle -- bash -c "cd /opt/whittle/web && npm ci --no-audit --no-fund && npm run build"
systemctl restart whittle
echo "Updated to $(git -C /opt/whittle log -1 --format='%h %s') and restarted. Running background runs were interrupted and can be resumed."
