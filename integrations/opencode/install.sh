#!/usr/bin/env bash
# Installs the Whittle integration for OpenCode: the bundled MCP server, the whittle skill
# and the /whittle and /whittle-save commands, into your global OpenCode config folder.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
config="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"

command -v node >/dev/null || { echo "Node.js 20 or newer is required." >&2; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)' || { echo "Node.js 20 or newer is required." >&2; exit 1; }

mkdir -p "$config/whittle" "$config/skills" "$config/commands"
cp "$here/dist/whittle.cjs" "$config/whittle/whittle.cjs"
rm -rf "$config/skills/whittle" && cp -R "$here/skills/whittle" "$config/skills/whittle"
cp "$here/commands/whittle.md" "$here/commands/whittle-save.md" "$config/commands/"
echo "Installed the Whittle MCP server, skill and commands into $config"

if command -v opencode >/dev/null; then
  if opencode mcp add whittle -- node "$config/whittle/whittle.cjs" mcp; then
    echo "Registered the whittle MCP server with OpenCode."
  else
    echo "Could not register automatically. Add the \"mcp\" block from opencode.example.jsonc to $config/opencode.jsonc, with \"command\": [\"node\", \"$config/whittle/whittle.cjs\", \"mcp\"]." >&2
  fi
else
  echo "OpenCode was not found on PATH. Add the \"mcp\" block from opencode.example.jsonc to $config/opencode.jsonc, with \"command\": [\"node\", \"$config/whittle/whittle.cjs\", \"mcp\"]."
fi
echo "Pipelines are read from ~/.whittle/pipelines (or WHITTLE_PIPELINES_DIR). Set your provider keys (for example OPENROUTER_API_KEY) in the shell you start OpenCode from, then restart OpenCode."
