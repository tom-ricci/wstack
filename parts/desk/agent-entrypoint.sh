#!/bin/sh
# Runs one agent: sets up its home for the day (git, gh, skills, its own start scripts), then the
# desk hosts its session (parts/desk/host.ts): Claude Code through the Agent SDK, or Codex through
# its app-server with WSTACK_HARNESS=codex.
#
# This script stays the container's first process, with the host under it. After a handoff the host
# exits with 75 (RESTART in parts/desk/restart.ts) and is started again here, so the container and
# whatever the agent has running in it stay. Any other exit ends the container, which starts again
# under its restart policy; a fresh conversation an admin asks for comes that way, by a marker the
# host leaves for its next start.
#
# Expects (the chart sets them):
#   WSTACK_CONFIG          path to this agent's wstack config (a mounted file)
#   AGENT_INSTRUCTIONS     optional path to the agent's own instructions for ~/desk (a mounted
#                          file): its CLAUDE.md, or AGENTS.md for Codex
#   WSTACK_HARNESS         claude (the default) or codex
#   WSTACK_INTRODUCTION    what every agent is told about itself and the office (a mounted file):
#                          Claude Code reads it where the chart mounts it, Codex as its global
#                          AGENTS.md (/etc/claude-code/CLAUDE.md by default)
#   WSTACK_AGENT_ID        the agent's id
#   WSTACK_DISPLAY_NAME    the agent's name, its git author
#   WSTACK_GIT_EMAIL       its git email
#   WSTACK_GITHUB_LOGIN    optional: the GitHub account its token belongs to
#   WSTACK_REMOTE_CONTROL  optional: its Remote Control name
#   WSTACK_EXTRAS          optional: path to the skills and MCP servers the chart gives it (extras.ts)
# and, when the chart mounts them, the GitHub token in /run/wstack/github/token.
set -eu

# where the chart mounts the agent's secrets, and where the image keeps its skills (moved only
# by the tests)
run=${WSTACK_RUN_DIR:-/run/wstack}
etc=${WSTACK_ETC_DIR:-/etc/wstack}
# this script's folder (the image runs it through a link), where its helpers are
here=$(dirname "$(readlink -f "$0")")

# Claude Code keeps an agent's memory and conversations by the folder it works in, so this never
# changes. (It never remembers the home itself as trusted, so it is one level down.)
work="$HOME/desk"
state="$HOME/.local/state/wstack"
# the folder had its old name (switchboard) before: move it once, so nothing kept there is lost
if [ -d "$HOME/.local/state/switchboard" ] && [ ! -e "$state" ]; then mv "$HOME/.local/state/switchboard" "$state"; fi
mkdir -p "$work" "$state"
cd "$work"
harness=${WSTACK_HARNESS:-claude}

if [ "$harness" = codex ]; then
  # Codex reads AGENTS.md: its global one (the introduction) in its home, and the agent's own in
  # ~/desk. The rest of its settings are the image's (/etc/codex/config.toml) and the desk's
  codex_home=${CODEX_HOME:-$HOME/.codex}
  mkdir -p "$codex_home"
  intro=${WSTACK_INTRODUCTION:-/etc/claude-code/CLAUDE.md}
  if [ -f "$intro" ]; then install -m 0644 "$intro" "$codex_home/AGENTS.md"; fi
  if [ -n "${AGENT_INSTRUCTIONS:-}" ] && [ -f "$AGENT_INSTRUCTIONS" ]; then install -m 0644 "$AGENT_INSTRUCTIONS" "$work/AGENTS.md"; fi
  echo "harness: codex"
else
  if [ -n "${AGENT_INSTRUCTIONS:-}" ] && [ -f "$AGENT_INSTRUCTIONS" ]; then install -m 0644 "$AGENT_INSTRUCTIONS" "$work/CLAUDE.md"; fi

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

  # the login: the agent's own, when its home has one (`wstack login <id>` makes it), so each agent
  # can be signed out alone and has Remote Control; otherwise the office's token (the Secret
  # claude-login, from `claude setup-token`), which can't run Remote Control. Claude Code takes
  # CLAUDE_CODE_OAUTH_TOKEN over a full login, so an agent with its own drops the token
  if [ -s "$HOME/.claude/.credentials.json" ]; then
    unset CLAUDE_CODE_OAUTH_TOKEN
    echo "login: its own (in this home)"
  elif [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
    echo "login: the office's token (wstack login ${WSTACK_AGENT_ID:-<id>} gives it its own)"
    [ -n "${WSTACK_REMOTE_CONTROL:-}" ] && echo "login: so no Remote Control until it has its own"
  else
    echo "login: none: sign it in with wstack login ${WSTACK_AGENT_ID:-<id>}"
  fi
fi

# git commits and tags as the agent, signed with a key of its own, made on the first start. Its
# public half is printed here and kept in ~/.ssh/signing_ed25519.pub (`wstack signing-keys`), to add
# to the GitHub account as a signing key
if [ -n "${WSTACK_DISPLAY_NAME:-}" ]; then
  email=${WSTACK_GIT_EMAIL:-${WSTACK_AGENT_ID:-agent}@wstack.invalid}
  key="$HOME/.ssh/signing_ed25519"
  if [ ! -e "$key" ]; then
    mkdir -p -m 700 "$HOME/.ssh"
    ssh-keygen -q -t ed25519 -N "" -C "$WSTACK_DISPLAY_NAME" -f "$key"
  fi
  echo "$email $(cat "$key.pub")" > "$HOME/.ssh/allowed_signers"
  git config --global user.name "$WSTACK_DISPLAY_NAME"
  git config --global user.email "$email"
  git config --global user.signingkey "$key"
  git config --global gpg.format ssh
  git config --global gpg.ssh.allowedSignersFile "$HOME/.ssh/allowed_signers"
  git config --global commit.gpgsign true
  git config --global tag.gpgsign true
  echo "signing key of $WSTACK_DISPLAY_NAME: $(cat "$key.pub")"
fi

# gh, and git over https, with the agent's own token (the Secret github-<id>), so each agent's
# token can be revoked alone. It becomes the active account; other accounts the agent was signed in
# to stay, for `gh auth switch`
token_file=$run/github/token
if [ -r "$token_file" ] && [ -s "$token_file" ]; then
  mkdir -p "$HOME/.config/gh"
  if [ -n "${WSTACK_GITHUB_LOGIN:-}" ]; then
    bun "$here/gh-hosts.ts" "$HOME/.config/gh/hosts.yml" "$WSTACK_GITHUB_LOGIN" "$token_file" || echo "gh: could not put the token in place"
  else
    # without the login gh asks GitHub whose token it is
    gh auth login --with-token <"$token_file" || echo "gh: could not sign in with the token"
  fi
  git config --global --replace-all credential.https://github.com.helper '!gh auth git-credential'
fi

# find-skills, as the image pins it. Written on every start, so a stale or edited copy is replaced.
# install, not cp: the image's copy is read-only (it is in the nix store), and cp would give the
# home's copy its mode, so the next start couldn't write over it
# (Claude Code reads skills from ~/.claude/skills, Codex from ~/.agents/skills)
skills="$HOME/.claude/skills"
[ "$harness" = codex ] && skills="$HOME/.agents/skills"
if [ -f "$etc/skills/find-skills/SKILL.md" ]; then
  install -D -m 0644 "$etc/skills/find-skills/SKILL.md" "$skills/find-skills/SKILL.md"
fi

# the chart's skills, over the ones the image has; one that can't be fetched stops nothing. It runs
# without any too, to take out what the chart no longer lists
if [ -n "${WSTACK_EXTRAS:-}" ] || [ -f "$state/skills.json" ]; then
  mkdir -p "$skills"
  bun "$here/extras.ts" "$skills" || echo "skills: could not put the chart's in place"
fi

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

# The host, again after each handoff. Kubernetes' SIGTERM comes to this process, and the host has to
# get it to have the agent's handoff written. (^C at a terminal reaches the host by itself.) Being
# the first process, the shell also reaps whatever ends without a parent.
host=
stopping=
trap 'stopping=1; [ -z "$host" ] || kill -TERM "$host" 2>/dev/null || :' TERM
trap 'stopping=1' INT
while :; do
  bun /opt/wstack/parts/desk/host.ts &
  host=$!
  # a signal that came just before the line above went to nobody
  [ -z "$stopping" ] || kill -TERM "$host" 2>/dev/null || :
  # a signal ends the wait, not the host: wait on
  while :; do
    code=0
    wait "$host" || code=$?
    kill -0 "$host" 2>/dev/null || break
  done
  if [ "$code" -ne 75 ] || [ -n "$stopping" ]; then exit "$code"; fi
  export WSTACK_KEPT_RUNNING=1
done
