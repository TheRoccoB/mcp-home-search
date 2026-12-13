#!/usr/bin/env bash
# One round of the GitHub-side Claude review for a pull request, for the orchestrating session.
#
#   scripts/review-pr.sh <pr>
#
# Checks the PR is open, dispatches .github/workflows/claude-review.yml for it (the workflow and the
# reviewer instructions always come from main), waits for that run to finish, then prints the review
# comment and the `claude-review` commit status on the PR's current head.
#
# Exit status: 0 only when `claude-review` is `success` on the PR's current head; 1 otherwise
# (BLOCK, INCOMPLETE, failed run, or the head moved since the review); 2 for a usage error, a PR
# that isn't open, or a failed dispatch. It never marks a PR ready, approves or merges; that stays
# with the orchestrator (ready) and the maintainer (merge). Needs `gh` logged in with access to the repo; uses the repo of
# the current directory unless GH_REPO is set.
set -euo pipefail

WORKFLOW=claude-review.yml
POLL_SECONDS=20
MAX_WAIT_SECONDS=$((45 * 60))

die() { echo "review-pr: $*" >&2; exit 2; }

[ $# -eq 1 ] || die "usage: scripts/review-pr.sh <pr>"
pr=$1
[[ "$pr" =~ ^[0-9]+$ ]] || die "not a PR number: $pr"

repo=${GH_REPO:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}
export GH_REPO=$repo

state=$(gh pr view "$pr" --json state -q .state) || die "can't read PR #$pr in $repo"
[ "$state" = OPEN ] || die "PR #$pr is $state, not open"
head=$(gh pr view "$pr" --json headRefOid -q .headRefOid)
echo "PR #$pr in $repo, head $head"

# Runs of this workflow that exist before the dispatch, so the new one can be told apart.
list_runs() {
  gh run list --workflow "$WORKFLOW" --event workflow_dispatch --limit 50 \
    --json databaseId,displayTitle -q '.[] | "\(.databaseId)\t\(.displayTitle)"'
}
before=$(list_runs)

out=$(gh workflow run "$WORKFLOW" -f pr="$pr" 2>&1) || { echo "$out" >&2; die "dispatch failed"; }
run_id=$(grep -oE '/actions/runs/[0-9]+' <<<"$out" | head -1 | grep -oE '[0-9]+$' || true)

if [ -z "$run_id" ]; then
  # Older gh doesn't print the run URL: find the new run named for this PR (run-name in the workflow).
  for _ in $(seq 1 12); do
    sleep 5
    run_id=$(list_runs | awk -F '\t' -v title="claude-review PR #$pr" 'title == $2 { print $1 }' \
      | grep -vxF -f <(cut -f1 <<<"$before" | grep . || echo none) | head -1 || true)
    [ -n "$run_id" ] && break
  done
fi
[ -n "$run_id" ] || { echo "review-pr: dispatched, but couldn't find the run; see gh run list --workflow $WORKFLOW" >&2; exit 1; }
echo "run: https://github.com/$repo/actions/runs/$run_id"

waited=0
while :; do
  status=$(gh run view "$run_id" --json status -q .status)
  [ "$status" = completed ] && break
  if [ "$waited" -ge "$MAX_WAIT_SECONDS" ]; then
    echo "review-pr: run $run_id still $status after $((waited / 60)) minutes; giving up waiting" >&2
    exit 1
  fi
  sleep "$POLL_SECONDS"
  waited=$((waited + POLL_SECONDS))
done
conclusion=$(gh run view "$run_id" --json conclusion -q .conclusion)
echo "run conclusion: $conclusion"

echo
echo "---- latest Claude review comment ----"
gh pr view "$pr" --json comments \
  -q '[.comments[] | select((.author.login | IN("github-actions", "github-actions[bot]")) and (.body | startswith("**Claude review:")))] | last | if . then "\(.url)\n\n\(.body)" else "(none)" end'
echo "--------------------------------------"
echo

now=$(gh pr view "$pr" --json headRefOid -q .headRefOid)
[ "$now" = "$head" ] || echo "note: the PR head moved from $head to $now since the dispatch"

# The combined status lists the latest status per context for the commit.
status_line=$(gh api "repos/$repo/commits/$now/status" \
  -q '[.statuses[] | select(.context == "claude-review")] | first | if . then "\(.state)\t\(.description)\t\(.target_url)" else "missing" end')
echo "claude-review on current head $now: $status_line"

if [ "$(cut -f1 <<<"$status_line")" = success ]; then
  echo "claude-review: success. Mark ready only if CI is green on this head too."
  exit 0
fi
echo "claude-review is not success on the current head: fix the findings and run another round" \
  "(at most two rounds; then hand the remaining findings to the maintainer)." >&2
exit 1
