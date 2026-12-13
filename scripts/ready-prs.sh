#!/usr/bin/env bash
# List the pull requests that are ready for the maintainer to merge: open, not draft, mergeable,
# every check run and commit status on the head green, and a `claude-review` status of success on
# that head (a missing one counts as not ready: GitHub lists only statuses that were reported).
#
#   scripts/ready-prs.sh
#
# Read-only. Prints "#<number>\t<title>\t<url>" per PR. Uses the repo of the current directory
# unless GH_REPO is set.
set -euo pipefail

gh pr list --state open --limit 100 \
  --json number,title,url,isDraft,mergeable,statusCheckRollup \
  -q '.[]
    | select(.isDraft | not)
    | select(.mergeable == "MERGEABLE")
    | select(all(.statusCheckRollup[];
        if .__typename == "StatusContext" then .state == "SUCCESS"
        else .status == "COMPLETED" and (.conclusion | IN("SUCCESS", "SKIPPED", "NEUTRAL")) end))
    | select(any(.statusCheckRollup[]; .__typename == "StatusContext" and .context == "claude-review" and .state == "SUCCESS"))
    | "#\(.number)\t\(.title)\t\(.url)"'
