#!/usr/bin/env bash
# prepare-commit-msg, for the agents' guarded git (git.sh): a commit is the agent's, under its own
# name and account, so what Claude Code or Codex adds to say it took part comes out of the message.
# Claude Code's settings already turn that off (parts/desk/claude.ts), and Codex has no such
# setting (OpenAI's side decides for the account); this catches what gets through: a
# Co-Authored-By line for an Anthropic or OpenAI address, a Claude-Session line, and the "Generated
# with Claude Code" or "Generated with Codex" line. Unlike commit-msg, git runs this hook even with
# --no-verify.
#
# $1 is the file the message is in. Lines that are only these go, and so do the blank lines they
# leave at the end.
set -euo pipefail
msg=$1
[ -f "$msg" ] || exit 0
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
grep -v -i -E \
  -e '^[[:space:]]*co-authored-by:.*@(anthropic|openai)\.com>?[[:space:]]*$' \
  -e '^[[:space:]]*claude-session:' \
  -e '^[[:space:]]*(🤖[[:space:]]*)?generated with \[?claude code\]?(\(https://(www\.)?(claude\.com|claude\.ai|anthropic\.com)[^)]*\))?[[:space:]]*$' \
  -e '^[[:space:]]*(🤖[[:space:]]*)?generated with \[?codex\]?(\(https://(www\.)?(openai\.com|chatgpt\.com)[^)]*\))?\.?[[:space:]]*$' \
  "$msg" >"$tmp" || true
# drop the blank lines left at the end
awk '{ lines[NR] = $0 } END { n = NR; while (n > 0 && lines[n] ~ /^[[:space:]]*$/) n--; for (i = 1; i <= n; i++) print lines[i] }' "$tmp" >"$msg"
