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
