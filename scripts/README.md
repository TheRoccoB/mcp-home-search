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
- `places/osmium.Dockerfile`: the osmium-tool image `build-places.ts` builds and uses when
  `osmium` is not installed locally.
- `build-gazetteer.ts` (`pnpm tsx scripts/build-gazetteer.ts <dir>`): rebuilds
  `assets/gazetteer/places.tsv.gz` from unzipped Census Gazetteer files. Local files only, no
  network; see `assets/gazetteer/README.md`.
- `usage.ts` (`pnpm usage`): prints RentCast and home photo usage from the ledger in
  `<DATA_DIR>/homes.sqlite` next to the caps. Read-only, no network, no key.
- `build-widget.ts` (`pnpm widget:build [--check]`): inlines `widget/src/` into
  `widget/widget.html` and bumps `widget/version.json` when the output changes; `--check` only
  reports a stale build.
- `widget-harness.ts` (`pnpm widget:harness`): dev-only page on 127.0.0.1 that plays the host and
  shows the widget with fixture results. Never deployed.
- `check-widget.ts` (`pnpm widget:check`): headless walk-through of the widget in the harness
  (light and dark, narrow and wide), with screenshots. Needs a local Chromium.
- `deploy.sh [<sha>] [--plan | --yes | --rollback | --status]`: the maintainer's deploy, from the
  laptop to the box over ssh. Deploys only a commit on `origin/main` whose CI passed; secrets come
  from `op run`, never from a file in this repo.
- `deploy-box.sh deploy <sha> | rollback | status`: the box half of a deploy, run as root by
  `deploy.sh`. Backs up the databases, starts the release and rolls back if it is not healthy.
- `backup-sqlite.sh [--keep N] [--label LABEL] <database> <dir>`: an online, integrity-checked copy
  of one SQLite file, keeping the newest N. Run by `deploy-box.sh` before every deploy.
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
