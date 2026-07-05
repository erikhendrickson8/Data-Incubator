#!/usr/bin/env bash
# Gmail MCP + Claude Desktop bootstrap for macOS.
#
# What this does, in order:
#   1. Checks Node.js, Python 3, and Claude Desktop are installed
#   2. Finds your downloaded OAuth credentials JSON (in ~/Downloads or a path
#      you pass as $1) and moves it to ~/.gmail-mcp/gcp-oauth.keys.json
#   3. Runs the Gmail MCP auth flow (opens your browser once)
#   4. Merges the "gmail" MCP entry into claude_desktop_config.json,
#      backing up any existing config
#   5. Restarts Claude Desktop
#
# Usage:
#   ./setup-gmail-mcp.sh                            # auto-find creds in ~/Downloads
#   ./setup-gmail-mcp.sh ~/some/path/creds.json     # explicit path
#
# You still have to do the Google Cloud step yourself (I can't sign in for you):
#   1. https://console.cloud.google.com  →  New Project ("Gmail Cleanup")
#   2. APIs & Services → Library → enable "Gmail API"
#   3. OAuth consent screen → External → add yourself as a test user
#   4. Credentials → Create OAuth client ID → Desktop app → Download JSON
#   5. Leave the downloaded file in ~/Downloads. Then run this script.

set -euo pipefail

MCP_DIR="$HOME/.gmail-mcp"
CREDS_TARGET="$MCP_DIR/gcp-oauth.keys.json"
CREDS_FILE="$MCP_DIR/credentials.json"
CONFIG_PATH="$HOME/Library/Application Support/Claude/claude_desktop_config.json"

step() { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m⚠ %s\033[0m\n' "$*" >&2; }
fail() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
ok()   { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }

step "Checking prerequisites"

command -v node >/dev/null || fail "Node.js not found. Install from https://nodejs.org or run: brew install node"
command -v npx  >/dev/null || fail "npx missing (should ship with Node). Reinstall Node."
command -v python3 >/dev/null || fail "python3 not found."
[[ -d "/Applications/Claude.app" ]] || fail "Claude Desktop not at /Applications/Claude.app. Install from https://claude.ai/download"
ok "Node $(node -v), Python $(python3 -V), Claude Desktop present"

step "Preparing $MCP_DIR"
mkdir -p "$MCP_DIR"
mkdir -p "$(dirname "$CONFIG_PATH")"

step "Locating OAuth credentials"
if [[ $# -gt 0 ]]; then
  [[ -f "$1" ]] || fail "You passed '$1' but that file doesn't exist."
  cp "$1" "$CREDS_TARGET"
  ok "Copied $1 → $CREDS_TARGET"
elif [[ -f "$CREDS_TARGET" ]]; then
  ok "Already at $CREDS_TARGET"
else
  CANDIDATE=$(ls -t "$HOME/Downloads"/client_secret_*.json 2>/dev/null | head -n1 || true)
  if [[ -z "$CANDIDATE" ]]; then
    cat <<EOF >&2

Could not find OAuth credentials.
Do the Google Cloud steps first (see the comment block at the top of this
script), then either:
  - leave the downloaded file in ~/Downloads and re-run me, or
  - re-run me with the file's path: ./setup-gmail-mcp.sh /path/to/creds.json

EOF
    exit 1
  fi
  mv "$CANDIDATE" "$CREDS_TARGET"
  ok "Moved $CANDIDATE → $CREDS_TARGET"
fi

step "Running Gmail MCP auth flow"
if [[ -f "$CREDS_FILE" ]]; then
  ok "Already authenticated ($CREDS_FILE exists). Skipping."
  echo "  Delete $CREDS_FILE and re-run this script if you need to re-auth."
else
  echo "A browser tab will open. Approve Gmail access for the same Google account"
  echo "whose inbox you want to clean."
  npx -y @gongrzhe/server-gmail-autoauth-mcp auth
  ok "Auth complete"
fi

step "Wiring MCP into Claude Desktop config"
python3 - "$CONFIG_PATH" <<'PY'
import json, shutil, sys
from pathlib import Path

path = Path(sys.argv[1])
path.parent.mkdir(parents=True, exist_ok=True)

if path.exists():
    backup = path.with_suffix(path.suffix + ".bak")
    shutil.copy2(path, backup)
    print(f"  Backed up existing config to {backup}")
    try:
        cfg = json.loads(path.read_text() or "{}")
    except json.JSONDecodeError as e:
        print(f"  Existing config is not valid JSON ({e}). Aborting.")
        sys.exit(2)
else:
    cfg = {}

cfg.setdefault("mcpServers", {})
if "gmail" in cfg["mcpServers"]:
    print("  Overwriting existing 'gmail' MCP entry.")
cfg["mcpServers"]["gmail"] = {
    "command": "npx",
    "args": ["@gongrzhe/server-gmail-autoauth-mcp"],
}
path.write_text(json.dumps(cfg, indent=2) + "\n")
print(f"  Wrote {path}")
PY
ok "Config updated"

step "Restarting Claude Desktop"
if pgrep -x "Claude" >/dev/null; then
  osascript -e 'quit app "Claude"' 2>/dev/null || true
  # Wait for it to actually exit; give up after ~10s and force-quit.
  for _ in {1..10}; do
    pgrep -x "Claude" >/dev/null || break
    sleep 1
  done
  pgrep -x "Claude" >/dev/null && pkill -x "Claude" || true
fi
sleep 1
open -a "Claude"
ok "Claude Desktop relaunched"

cat <<EOF

===============================================================
Setup complete.

In a new Claude Desktop chat, try:
    List my Gmail labels.

If it responds with a list, you're wired up.

Next, work through the cleanup checklist at:
    gmail-organizer/mac-setup/cleanup-prompts.txt
===============================================================
EOF
