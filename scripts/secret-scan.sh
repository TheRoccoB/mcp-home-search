#!/usr/bin/env bash
# The CI secret scan (the `secrets` job in .github/workflows/ci.yml): gitleaks over the commits this
# run is responsible for, and nothing else, so a flagged commit on one branch cannot fail every other
# branch's check.
#
#   pull_request  the commits the PR adds: reachable from the PR head and not from the base branch
#                 (HEAD_SHA --not BASE_SHA <first parent of the merge ref>). Merge commits in the PR
#                 are scanned for what the merge itself changed (--diff-merges=remerge: conflict
#                 resolutions and edits made during the merge), not for the merged-in main history.
#   push (main)   all of main's history: every commit reachable from the pushed SHA.
#
# Inputs come from the environment (never from ${{ }} inside a script): EVENT_NAME, and per event
# BASE_SHA, HEAD_SHA and MERGE_SHA (pull_request) or PUSH_SHA and PUSH_REF (push). Every SHA must be
# 40 lowercase hex characters and a commit in this clone (checkout with fetch-depth: 0). Anything
# missing, malformed or unknown fails the job: it never falls back to scanning nothing.
# .gitleaksignore (and a .gitleaks.toml, if one is added) are read from the working directory.
set -euo pipefail

die() {
  echo "secret-scan: $*" >&2
  exit 1
}

# need_commit NAME VALUE: VALUE is a full SHA naming a commit present in this clone.
need_commit() {
  [[ $2 =~ ^[0-9a-f]{40}$ ]] || die "$1 is not a 40-character hex SHA: '$2'"
  git cat-file -e "$2^{commit}" 2>/dev/null || die "$1 $2 is not a commit in this clone"
}

case "${EVENT_NAME:-}" in
  pull_request)
    need_commit BASE_SHA "${BASE_SHA:-}"
    need_commit HEAD_SHA "${HEAD_SHA:-}"
    need_commit MERGE_SHA "${MERGE_SHA:-}"
    exclude=("$BASE_SHA")
    # The merge ref (GITHUB_SHA) is GitHub's test merge of the head into the base: parents are the
    # base tip it merged into and the PR head. Excluding that base tip too covers a base that moved
    # after the event's BASE_SHA was taken. Only when the shape is as expected; else BASE_SHA alone.
    parents=$(git rev-list --parents -n 1 "$MERGE_SHA")
    read -r _ merge_p1 merge_p2 merge_extra <<<"$parents" || true
    if [[ -n ${merge_p2:-} && -z ${merge_extra:-} && $merge_p2 == "$HEAD_SHA" ]]; then
      exclude+=("$merge_p1")
    else
      echo "secret-scan: MERGE_SHA is not a merge of HEAD_SHA into the base; excluding BASE_SHA only" >&2
    fi
    range=("$HEAD_SHA" --not "${exclude[@]}")
    ;;
  push)
    [[ ${PUSH_REF:-} == refs/heads/main ]] || die "push scans run only for refs/heads/main, not '${PUSH_REF:-}'"
    need_commit PUSH_SHA "${PUSH_SHA:-}"
    range=("$PUSH_SHA")
    ;;
  *)
    die "no scan range defined for event '${EVENT_NAME:-}'; add one here before adding the trigger"
    ;;
esac

count=$(git rev-list --count "${range[@]}") || die "could not list the commits in: ${range[*]}"
echo "secret-scan: $EVENT_NAME: scanning $count commit(s): ${range[*]}"

# gitleaks passes --log-opts to `git log -p -U0` split on spaces; every word here is a SHA or a flag.
gitleaks git --redact --no-banner --verbose \
  --log-opts="--full-history --diff-merges=remerge ${range[*]}"
