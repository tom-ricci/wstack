#!@bash@
# git, as the agents have it: every command runs with pre-push.sh as its pre-push hook, so a push
# can't rewrite or delete a default branch, and prepare-commit-msg.sh as its prepare-commit-msg
# hook, so a commit carries no Claude Code attribution (the agent's account is the author). A push can't skip the hook with --no-verify, and no
# command can point core.hooksPath elsewhere (on the command line or through GIT_CONFIG_*). The
# repos' own rulesets are the real guard; this stops it on the agent's side first, and on repos
# without rulesets.
#
# The image builds it with @git@ (the real git) and @hooks@ (a folder holding pre-push) filled in.
shopt -s nocasematch

refuse() {
  echo "git: $1 is turned off here (it would skip the default-branch guard)" >&2
  exit 1
}

push=
for arg in "$@"; do [ "$arg" = push ] && push=1; done
for arg in "$@"; do
  case "$arg" in
    core.hooksPath=* | --config-env=core.hooksPath=*) refuse "$arg" ;;
  esac
  # git takes any unambiguous start of a long option, so --no-veri is --no-verify too
  if [ -n "$push" ] && [ "${#arg}" -ge 6 ] && [[ "--no-verify" == "$arg"* ]]; then refuse "push $arg"; fi
done
# the same setting from the environment. git hands its -c settings to what it runs (a hook calling
# git, say) in GIT_CONFIG_PARAMETERS, so this wrapper's own setting comes back there, and is fine
for name in "${!GIT_CONFIG_KEY_@}"; do
  [[ "${!name}" == core.hooksPath ]] && refuse "$name=${!name}"
done
params=${GIT_CONFIG_PARAMETERS:-}
params=${params//"'core.hooksPath'='@hooks@'"/}
[[ "$params" == *core.hooksPath* ]] && refuse "core.hooksPath in GIT_CONFIG_PARAMETERS"

exec @git@ -c core.hooksPath=@hooks@ "$@"
