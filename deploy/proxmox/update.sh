#!/usr/bin/env bash
# Updates an installed Whittle to the latest code on its branch and restarts it. Run as root.
# Settings, token, pipelines and run history are kept.  Usage: bash update.sh [--branch main]
# If the new version does not build, the previous version is rebuilt and started again.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run this as root." >&2; exit 1; }
[ -d /opt/whittle/.git ] || { echo "Whittle is not installed in /opt/whittle; run install.sh first." >&2; exit 1; }
# The checkout belongs to the whittle user: run git as that user (git refuses a repository owned by someone else).
git_w() { runuser -u whittle -- git -C /opt/whittle "$@"; }
build() { runuser -u whittle -- bash -c "cd /opt/whittle/web && npm ci --no-audit --no-fund && npm run build"; }

BRANCH="$(git_w rev-parse --abbrev-ref HEAD)"
if [ "${1:-}" = "--branch" ]; then
  [ -n "${2:-}" ] || { echo "--branch needs a branch name." >&2; exit 2; }
  BRANCH="$2"
fi
git check-ref-format --branch "$BRANCH" >/dev/null 2>&1 || { echo "Not a valid branch name: $BRANCH" >&2; exit 2; }
[ "$BRANCH" != "HEAD" ] || { echo "The checkout is not on a branch; pass --branch <name>." >&2; exit 2; }

PREVIOUS="$(git_w rev-parse HEAD)"
git_w fetch --depth 1 origin "$BRANCH"
git_w checkout -q -B "$BRANCH" FETCH_HEAD
# The build replaces node_modules and .next, which the running server uses: stop it first.
systemctl stop whittle
if ! build; then
  echo "The new version did not build. Going back to ${PREVIOUS:0:7}." >&2
  git_w checkout -q -B "$BRANCH" "$PREVIOUS"
  build && systemctl start whittle
  exit 1
fi
systemctl start whittle
echo "Updated to $(git_w log -1 --format='%h %s') and restarted. Running background runs were interrupted and can be resumed."
