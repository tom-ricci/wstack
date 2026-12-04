#!/bin/sh
# Runs one agent: Claude Code in a tmux session, with switchboard as its channel. The container
# lives as long as the session does, so ending the session restarts the agent under the
# container's restart policy. That is also how an agent gets a fresh conversation: the harness
# leaves a marker and ends the session, and the next start sees the marker.
#
# Expects:
#   SWITCHBOARD_CONFIG   path to this agent's switchboard config (a mounted file)
#   AGENT_INSTRUCTIONS   optional path to a CLAUDE.md for this agent (a mounted file)
set -eu

work="$HOME/work"
state="$HOME/.local/state/switchboard"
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

hook() { printf '[{"hooks":[{"type":"command","command":"bun /opt/switchboard/src/hook.ts %s"}]}]' "$1"; }
cat > "$state/mcp.json" <<JSON
{"mcpServers":{"discord":{"command":"bun","args":["/opt/switchboard/src/server.ts"]}}}
JSON
cat > "$state/settings.json" <<JSON
{"hooks":{"SessionStart":$(hook SessionStart),"UserPromptSubmit":$(hook UserPromptSubmit),"Stop":$(hook Stop),"StopFailure":$(hook StopFailure),"PostToolUse":$(hook PostToolUse),"Notification":$(hook Notification)}}
JSON

# a refused request ends the turn with an error instead of opening a dialog nobody would answer
export CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1
export SWITCHBOARD_STATE_DIR="$state"
export SWITCHBOARD_SELF_RESTART=1
# the harness can stop a turn (features.interrupt) by sending Escape to this session
export SWITCHBOARD_TMUX=agent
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

# headless: switchboard hosts the session through the Agent SDK (src/host.ts), with no tmux and
# no terminal to answer. When it exits, the container restarts, as it does when a session ends.
if [ "${SWITCHBOARD_MODE:-}" = sdk ]; then
  start_own
  exec bun /opt/switchboard/src/host.ts
fi
start_own

claude="claude --strict-mcp-config --mcp-config $state/mcp.json --settings $state/settings.json --dangerously-load-development-channels server:discord --dangerously-skip-permissions"
if [ -f "$state/fresh-start" ]; then
  # started afresh in place of a session that could not go on: say why, and do not continue it
  export SWITCHBOARD_FRESH_START="$(date +%s)000:$(cat "$state/fresh-start")"
  rm -f "$state/fresh-start"
  run="$claude"
else
  run="$claude --continue || $claude"
fi

tmux new-session -d -s agent -x 170 -y 50 "$run"

# Claude Code asks for a confirmation before loading a channel that is not on its approved list,
# and may ask to trust the folder first. Nobody is at the terminal, so the answers are given here.
for _ in $(seq 1 60); do
  sleep 1
  pane="$(tmux capture-pane -p -t agent 2>/dev/null || true)"
  case "$pane" in
    *"local development"*) tmux send-keys -t agent Enter ;;
    *"Yes, I trust this folder"*) tmux send-keys -t agent Down; tmux send-keys -t agent Enter ;;
    *"bypass permissions on"*) break ;;
  esac
done

while tmux has-session -t agent 2>/dev/null; do sleep 5; done
