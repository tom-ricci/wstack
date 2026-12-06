#!/bin/sh
# Runs one agent: the desk hosts its Claude Code session through the Agent SDK (parts/desk/host.ts).
# The container lives as long as the host does, so the host exiting restarts the agent under the
# container's restart policy. That is also how an agent gets a fresh conversation: the host
# leaves a marker and exits, and the next start sees the marker.
#
# Expects:
#   WSTACK_CONFIG   path to this agent's wstack config (a mounted file)
#   AGENT_INSTRUCTIONS   optional path to a CLAUDE.md for this agent (a mounted file)
set -eu

work="$HOME/work"
state="$HOME/.local/state/wstack"
# the folder had its old name (switchboard) before: move it once, so nothing kept there is lost
if [ -d "$HOME/.local/state/switchboard" ] && [ ! -e "$state" ]; then mv "$HOME/.local/state/switchboard" "$state"; fi
mkdir -p "$work" "$state"
cd "$work"
[ -n "${AGENT_INSTRUCTIONS:-}" ] && cp "$AGENT_INSTRUCTIONS" "$work/CLAUDE.md"

# a home that has never run Claude Code would stop at its first-run questions (theme, and the
# warning about running without permission prompts), which nobody is there to answer
if [ ! -f "$HOME/.claude.json" ]; then
  # with an API key in place of a login, Claude Code also asks once whether to use the key; it
  # remembers the answer by the key's last 20 characters
  approved=""
  [ -n "${ANTHROPIC_API_KEY:-}" ] && approved="$(printf '%s' "$ANTHROPIC_API_KEY" | tail -c 20)"
  printf '{"hasCompletedOnboarding":true,"bypassPermissionsModeAccepted":true,"theme":"dark","customApiKeyResponses":{"approved":["%s"],"rejected":[]}}\n' "$approved" > "$HOME/.claude.json"
fi

# the folder the agent works in is its own, so it is marked as trusted; Claude Code would
# otherwise ask at every first start, with "No, exit" as the default answer
node -e '
const fs = require("fs"), path = process.env.HOME + "/.claude.json", work = process.argv[1]
const config = JSON.parse(fs.readFileSync(path, "utf8"))
config.projects = config.projects || {}
config.projects[work] = { ...(config.projects[work] || {}), hasTrustDialogAccepted: true }
fs.writeFileSync(path, JSON.stringify(config, null, 2))
' "$work"

# a refused request ends the turn with an error instead of opening a dialog nobody would answer
export CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1
export WSTACK_STATE_DIR="$state"
# the harness's tools are in the session from the start: deferred, a model reaches only for the
# ones it already knows (found live: with passing on, no agent ever loaded the pass tool)
export ENABLE_TOOL_SEARCH=false

# whatever the agent asks to have running from its own home, every start: each executable in
# ~/.config/agent-start.d (a watcher, say), in the background, its output in
# ~/.local/state/agent-start.log. They end with the container
start_own() {
  [ -d "$HOME/.config/agent-start.d" ] || return 0
  mkdir -p "$HOME/.local/state"
  for f in "$HOME"/.config/agent-start.d/*; do
    [ -f "$f" ] && [ -x "$f" ] && "$f" >>"$HOME/.local/state/agent-start.log" 2>&1 &
  done
}

start_own
exec bun /opt/wstack/parts/desk/host.ts
