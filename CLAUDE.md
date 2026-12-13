# Rules for agents working in this repo

This repo is **public**. Every push is visible at once.

## Layout

- `src/main.ts` starts the server; `src/server.ts` builds the Express app (`/healthz`, `/mcp`) and a
  fresh MCP server per request (stateless Streamable HTTP).
- `src/config.ts` is the only place that reads environment variables (`loadConfig()`).
- `src/hostCheck.ts` is the Host header allowlist; `src/widget.ts` serves the widget resource.
- `src/storage/` opens the SQLite file (`<DATA_DIR>/homes.sqlite`, `node:sqlite`); each feature
  registers its own numbered migrations under a namespace with `storage.migrate()`.
- `src/rentcast/` is the listings client: every live request goes through its ledger and caps
  (`RentCastClient`); `FixtureListingSource` answers the same queries from `fixtures/rentcast/`.
- `src/search/` is the search service behind the tools: fair-housing screen, location planning,
  listing queries, enrichment providers, home details, the payment calculator, and the shared
  per-process services (`createServices`). `DATA_MODE=fixtures` (the default) serves synthetic
  listings and made-up map measurements with no network; `DATA_MODE=live` uses RentCast through
  its capped, cached client and answers map criteria from the places file (below).
- `src/tools/` registers MCP tools (descriptions in `src/tools/descriptions.ts`); `src/core/`,
  `src/rentcast/`, `src/places/`, `src/enrich/` and `src/auth/` hold the search logic, the
  listings client, town lookup, enrichment and login.
- `src/shared/` holds pure helpers with no imports that several layers use: the one great-circle
  distance (`haversineMiles`, `milesBetween`, `LatLon`) and the place-name key (`normalizeName`).
- `src/auth/` is login, behind `AUTH_REQUIRED` (off by default): better-auth with the `emailOTP`
  and `@better-auth/mcp` plugins (`createAuthFromConfig`, `mountAuthRoutes`, `requireAccessToken`),
  the email allowlist, the mail caps and the login and consent pages. See `docs/auth-research.md`.
- `src/stats/` is the daily usage log, the `/stats` usage monitor (off by default; counts against
  caps and daily totals only; served on its own `MONITOR_HOST` behind Cloudflare Access) and the
  optional usage alerts (`ALERT_WEBHOOK_URL`, empty by default).
- `widget/` is the widget (sources in `widget/src/`, built file `widget/widget.html`, dev harness in
  `widget/dev/`); `src/images.ts` holds the image routes: stored home photos (`/img/home/:id`,
  read-only) and Street View (a 404 stub while the flag is off); `evals/`, `fixtures/`, `scripts/`
  and `tests/` as named.
- `src/photos/` is home photos, behind `HOME_PHOTOS_ENABLED` (off by default): one capped Serper.dev
  image search per home, started only inside `search_homes`. It contacts only google.serper.dev and
  Google's thumbnail host (`encrypted-tbn<N>.gstatic.com`), never a result's `imageUrl` or `link`.
- `assets/gazetteer/places.tsv.gz` is the bundled US town list (Census data, public domain), read at
  run time by `src/places/`. Rebuild it only with `scripts/build-gazetteer.ts`; see its README.
- `places.sqlite` (map data: places and roads from OpenStreetMap and NCES) is built by the maintainer
  with `pnpm places:build` and read only by `src/enrich/placesDb.ts`; it is never in git and never
  fetched at run time or in tests (tests write tiny synthetic ones). See README, "Map data".

## Workflow

- One branch and one git worktree per change. Open pull requests as drafts.
- Never merge a pull request and never push to `main`. A maintainer merges.
- Every PR description starts with a `## Goal` section: a few plain sentences on what the change
  achieves and why. Detail for reviewers goes below it.
- Do not add "Generated with" lines or AI co-author trailers to commits or PRs.
- Run `pnpm check` (lint, typecheck, tests, build) before every push.
- The review loop, in order:
  1. Open the PR as a draft and run the local checks (`pnpm check`, plus `pnpm widget:check` for a
     widget change).
  2. Run `scripts/review-pr.sh <pr>`. It dispatches `.github/workflows/claude-review.yml` (which,
     with its reviewer instructions in `.claude/agents/adversarial-reviewer.md`, always runs from
     `main`), waits, prints the review, and exits 0 only when the `claude-review` commit status is
     `success` on the PR's current head. A status belongs to one commit: every push needs a new review.
  3. Fix the `block` findings, push, and run it again. At most two review rounds per PR; after the
     second, hand the remaining findings to the maintainer instead of looping.
  4. Only the orchestrating session marks a PR ready, and only when CI is green and `claude-review`
     is `success` on the current head. `scripts/ready-prs.sh` lists the PRs in that state.
  5. The maintainer merges. A ruleset on `main` (added by the maintainer) requires the CI checks and
     `claude-review`; until it exists, nothing but this loop enforces them.
- A PR that must merge after another one carries a line `Merge after: #N` in its description.
- A PR that changes anything under `.github/` says so in its description, for a human read: the
  AI review and CI can't vouch for changes to their own workflows.
- Before a UI change is handed over, walk through it in a headless browser and fix what you find.
- When something is blocked, do not work around a rule: stop and report the blocker.

## Money and limits

- Nothing may cost money by surprise. Never add a paid service, never raise a spend cap, and never
  turn on a feature flag that is off by default. Those are maintainer decisions made in config.
- Every paid or rate-limited call goes through a client with a cache and a hard cap.

## Secrets and private data

- Never commit secrets, tokens or `.env` files. Secrets reach the server only as environment
  variables at run time. Never print a secret, log it, or put it on a command line.
- Never commit real people's names, email addresses or other personal details. Test data uses
  `example.com` addresses and made-up people.
- Private notes, competitor research and allowlists live outside this repo and never come into it.
  Do not copy other products' text (such as their tool descriptions) verbatim.

## External services

- Tests never touch the network. `tests/setup/no-network.ts` blocks every non-loopback connection;
  do not weaken it. Use recorded or synthetic fixtures.
- Never call Zillow's, Redfin's or Realtor.com's servers, from code, tests or scripts.
- Do not create servers, change DNS or deploy. Infrastructure changes are made by the maintainer.

## Widget

- Edit the sources in `widget/src/` (`widget.html`, `widget.css`, `widget.js`), never
  `widget/widget.html`. `pnpm widget:build` inlines them into `widget/widget.html` and bumps the
  version in `widget/version.json`, which is part of `WIDGET_URI` (hosts cache the widget by URI).
  A unit test fails when the built file or its version is stale.
- The widget loads nothing from the network except the map's tile images (`MAP_TILE_URL`; empty
  means no map) and home images from this server's own image routes (only while photos or Street
  View are on). Its CSP is declared on the resource (`_meta.ui.csp`
  and `openai/widgetCSP`, built by `widgetCsp()` in `src/widget.ts`); add an origin there only with
  the feature that needs it.
- `pnpm widget:harness` serves a dev-only page that plays the host and feeds the widget fixture
  results; `pnpm widget:check` walks it headlessly (light and dark, narrow and wide) and must pass
  before a widget change is handed over.
