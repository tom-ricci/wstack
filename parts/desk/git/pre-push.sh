#!/usr/bin/env bash
# The agents' pre-push hook (git.sh gives every git command it, as a hook from git's config). It
# refuses any push that rewrites or deletes the remote's default branch, or main/master/trunk: that
# is, a force push or a deletion there. Ordinary pushes, and force pushes to other branches, go
# through. git runs the repo's own pre-push hook after it, as usual.
#
# git runs it as: pre-push <remote name> <remote url>, with one line per ref on stdin:
#   <local ref> <local sha> <remote ref> <remote sha>
set -euo pipefail

remote=$1
zero=0000000000000000000000000000000000000000

# the remote's default branch, as its HEAD names it. if the remote can't be asked, only
# main, master and trunk are protected
default=$(git ls-remote --symref "$remote" HEAD 2>/dev/null | sed -n 's|^ref: refs/heads/\(.*\)\tHEAD$|\1|p' || true)

protected() {
  case "$1" in
    refs/heads/main | refs/heads/master | refs/heads/trunk) return 0 ;;
    "refs/heads/$default") [ -n "$default" ] ;;
    *) return 1 ;;
  esac
}

refs=$(cat)
while read -r _ local_sha remote_ref remote_sha; do
  [ -n "${remote_ref:-}" ] || continue
  protected "$remote_ref" || continue
  branch=${remote_ref#refs/heads/}
  if [ "$local_sha" = "$zero" ]; then
    echo "push refused: it would delete $branch on $remote, the default branch" >&2
    exit 1
  fi
  # a new branch on the remote is fine. otherwise what's there must be in what we push
  if [ "$remote_sha" != "$zero" ] && ! git merge-base --is-ancestor "$remote_sha" "$local_sha" 2>/dev/null; then
    echo "push refused: it would rewrite $branch on $remote (a force push, or $remote_sha isn't here: fetch and rebase first)" >&2
    exit 1
  fi
done <<<"$refs"

