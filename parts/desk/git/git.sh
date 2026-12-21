#!@bash@
# git, as the agents have it: every command runs with the office's two hooks, as hooks from git's
# config (`hook.<name>.event` and `.command`, see git-hook(1)): pre-push.sh at pre-push, so a push
# can't rewrite or delete a default branch, and prepare-commit-msg.sh at prepare-commit-msg, so a
# commit carries no Claude Code or Codex attribution (the agent's account is the author).
#
# Hooks from config run beside the hooks folder, not instead of it: a repo's own hooks run as usual
# (any in its config before ours, then its hooks folder: .git/hooks, or wherever core.hooksPath
# points, husky's .husky say). So a tool that sets core.hooksPath=/dev/null to keep the user's
# hooks out of its own git calls only quiets the hooks folder, and ours still run.
#
# Ours go last among the settings, after any the caller gives before the command, so the caller
# can't turn them off or point them elsewhere (hook.<name>.enabled, hook.<event>.enabled, an empty
# event, another command): a later setting wins over an earlier one, and the command line over the
# environment (GIT_CONFIG_*) and every config file. A push can't skip them with --no-verify, which
# skips every pre-push hook. The repos' own rulesets are the real guard; this stops it on the
# agent's side first, and on repos without rulesets.
#
# The image builds it with @git@ (the real git) and @hooks@ (the folder holding both hooks) filled in.

ours=(
  -c hook.wstack-guard.event=pre-push
  -c hook.wstack-guard.command=@hooks@/pre-push
  -c hook.wstack-guard.enabled=true
  -c hook.pre-push.enabled=true
  -c hook.wstack-attribution.event=prepare-commit-msg
  -c hook.wstack-attribution.command=@hooks@/prepare-commit-msg
  -c hook.wstack-attribution.enabled=true
  -c hook.prepare-commit-msg.enabled=true
)

# git's own options, before the command. These take the next word as their value
opts=()
while [ $# -gt 0 ]; do
  case "$1" in
    -c | -C | --config-env | --git-dir | --work-tree | --namespace | --shallow-file | --attr-source)
      opts+=("$1" "${@:2:1}")
      shift
      [ $# -gt 0 ] && shift
      ;;
    # these are commands of their own
    --help | --version | -h | -v) break ;;
    -*)
      opts+=("$1")
      shift
      ;;
    *) break ;;
  esac
done

# git takes any unambiguous start of a long option, so --no-veri is --no-verify too
if [ "${1:-}" = push ]; then
  for arg in "${@:2}"; do
    [ "$arg" = -- ] && break
    if [ "${#arg}" -ge 6 ] && [[ "--no-verify" == "$arg"* ]]; then
      echo "git: push $arg is turned off here (it would skip the default-branch guard)" >&2
      exit 1
    fi
  done
fi

exec @git@ "${opts[@]}" "${ours[@]}" "$@"
