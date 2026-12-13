Hand-run scripts. Tests never run these.

- `generate-synthetic-fixtures.ts` (`pnpm fixtures:synthetic`): writes the synthetic RentCast
  fixtures in `fixtures/rentcast/`. Free, offline, deterministic.
- `record-fixtures.ts` (`pnpm record-fixtures`): replaces those fixtures with real RentCast
  responses. **Spends real requests**, one per query in `src/rentcast/plan.ts`, through the same
  ledger and caps as the server (`DATA_DIR`). Without `--yes` it prints the plan and the ledger
  and stops. With `--yes` it also needs `RENTCAST_ENABLED=true` and `RENTCAST_API_KEY` injected at
  run time (for example `op run --env-file=<template> -- pnpm record-fixtures --yes`), refuses if
  the caps cannot cover the whole plan, and prints the ledger after. It writes to `FIXTURES_DIR`
  when set (`FIXTURES_DIR=/some/private/dir pnpm record-fixtures --yes`), so real listings can be
  kept out of this public repo; otherwise to `fixtures/rentcast/`.
- `build-places.ts` (`pnpm places:build --work <dir> [--region us/<state>] [--yes]`): builds the
  places file (`places.sqlite`) the map criteria read, from OpenStreetMap (Geofabrik) and NCES
  school data. Prints its downloads and their sizes first and starts only with `--yes`; resumable;
  needs `curl`, `unzip` and `osmium` or Docker. See README, "Map data".
- `upload-places.sh <places.sqlite> [--yes] [--restart]`: copies a built places file to the box
  (rsync to a temporary name, sha256 check, atomic rename), separate from the app deploy.
- `review-pr.sh <pr>`: one round of the GitHub-side Claude review (see the review loop in
  `CLAUDE.md`). Dispatches `claude-review.yml` for the PR, waits for the run, prints the review and
  the `claude-review` commit status, and exits 0 only when that status is `success` on the PR's
  current head. Never marks a PR ready or merges. Each run uses the Claude subscription behind
  the `CLAUDE_CODE_OAUTH_TOKEN` repo secret.
- `ready-prs.sh`: lists open, non-draft, mergeable PRs whose every check and status is green,
  including `claude-review: success` on the head. Read-only.

Run by CI:

- `secret-scan.sh`: the `secrets` job in `.github/workflows/ci.yml`. Runs gitleaks over the commits
  a PR adds (on `pull_request`) or over all of `main`'s history (on a push to `main`), never other
  branches. Takes SHAs from the environment, validates them, and fails rather than scan nothing.
  Locally: `EVENT_NAME=push PUSH_REF=refs/heads/main PUSH_SHA=$(git rev-parse HEAD) scripts/secret-scan.sh`.
