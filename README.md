# mcp-home-search

An MCP server that lets ChatGPT and Claude search US homes for sale or for rent by whatever criteria
you give it, and then tells you which criteria it applied as filters, which it only used to rank
homes, and which it could not check.

Most home searches with many criteria fail the same way: one criterion nobody can check empties the
list, and the user is not told which one. This server treats every criterion explicitly:

1. **Hard criteria** (place, price, bedrooms, year built and so on) are filters.
2. **Soft criteria** ("near a park", "quiet street", "a pool would be nice") rank homes. They never
   remove one, so they can never empty the list.
3. A **funnel** counts the homes left after each filter, and how many homes meet each soft criterion.
4. A **criteria report** lists what was applied (and where it ran), what was scored (with the
   measured value per home), and what could not be verified, with the reason.

It is a two-day build. Read the "Trade-offs" section before relying on it.

> **Status, 2026-12-12 (UTC).** Works locally against synthetic development listings. Not deployed yet,
> and not yet tried inside ChatGPT or Claude. Parts marked *(PR #n)* below are in open pull
> requests that are not merged into `main` yet.

## Contents

1. [What it is and how to install it](#1-what-it-is-and-how-to-install-it)
2. [Demo video](#2-demo-video)
3. [Architecture and search flow](#3-architecture-and-search-flow)
4. [Compared with the big home-search apps](#4-compared-with-the-big-home-search-apps)
5. [Eval results](#5-eval-results)
6. [Security and cost controls](#6-security-and-cost-controls)
7. [Trade-offs and what comes next](#7-trade-offs-and-what-comes-next)
8. [How this maps to job search](#8-how-this-maps-to-job-search)
9. [Run it locally](#run-it-locally), [Checks](#checks), [Evals](#evals), [Usage page](#usage-page-stats)

## 1. What it is and how to install it

Three read-only MCP tools, served over Streamable HTTP at `/mcp` (stateless: every call carries its
full set of filters, and nothing from one search reaches the next):

| Tool | What it does |
|---|---|
| `search_homes` | Searches listings for sale or long-term rent. Takes a place (city and state, ZIP, up to 3 towns, or a point and radius), ranges for price, bedrooms, bathrooms, square feet, lot size, year built and days on market, property types, a maximum HOA fee, places to be near, a quiet-street wish, nice-to-haves, a stretch price ceiling and free-text wishes. Returns the top homes, the criteria report, the funnel and the exact filters used. Refuses fair-housing steering. Runs a search that asks for a "safe" or "low-crime" area on its other criteria and reports safety as not verified (there is no crime data). Asks a question for "family-friendly" and for ambiguous town names. |
| `get_home_details` | Every field of one home from the results, its price history, listing agent and office, and what is nearby. Reads only data the server already holds, so it never spends a listing request. |
| `estimate_payment` | Monthly cost of buying: principal and interest, property tax, home insurance, mortgage insurance under 20% down, and HOA. Pure arithmetic with rough defaults the user can override. |

The tools also carry a widget (result cards, criteria chips, the funnel, a details view) for hosts
that render MCP Apps widgets. In `main` today the widget is a placeholder that shows the raw
result; the real one is in *(PR #9)*.

### Install in ChatGPT and Claude

> **Placeholder.** No public deployment exists yet, so there is no address to install. When there
> is one, it will be listed here, behind an email login for an allowlist *(PR #8)*.

To try it against your own copy:

1. Run the server locally (see [Run it locally](#run-it-locally)) and put it behind an HTTPS tunnel
   you control. Add the tunnel's hostname to `ALLOWED_HOSTS`.
2. In ChatGPT (developer mode) or in Claude, add a custom connector with the URL
   `https://<your-tunnel-host>/mcp`.
3. Start a **new chat** and ask for homes. Chats opened before the connector was added may not see
   it.

## 2. Demo video

> **Placeholder: a 2-minute demo video goes here** (a many-criteria search, the funnel and the
> criteria report, a refinement, and a fair-housing refusal). Not recorded yet.

## 3. Architecture and search flow

```
ChatGPT / Claude
      │  MCP over Streamable HTTP, POST /mcp (stateless)
      ▼
Express app ── Host header allowlist ── /healthz, /stats (off by default)
      │
      ▼
MCP server, built fresh for every request
  ├─ tools: search_homes, get_home_details, estimate_payment   src/tools/
  ├─ widget resource                                             src/widget.ts, widget/
  └─ search service                                              src/search/
       ├─ fair-housing screen                                    src/search/fairHousing.ts
       ├─ towns to coordinates, multi-town planner               src/places/ (US Census Gazetteer, bundled)
       ├─ listings: RentCast client or fixtures                  src/rentcast/
       │    └─ response cache, request ledger, spend caps
       ├─ enrichment: OpenStreetMap Overpass, cached             src/enrich/
       └─ criteria core: filters, scoring, funnel, report        src/core/ (pure functions)
SQLite (node:sqlite, one file): RentCast cache and ledger, enrichment cache, daily usage totals
```

What one `search_homes` call does:

1. **Screen.** Refuse if the model declared a protected characteristic or wrote steering wording
   into the free text. Ask a question for "family-friendly". Crime and safety wording is not
   refused: it is reported as not verified, with a pointer to local police data.
2. **Plan places.** One city becomes one listing query. Several towns are resolved to coordinates
   from the bundled Census Gazetteer; towns that fit in one circle of up to 25 miles share one
   radius query, otherwise up to 3 queries. An ambiguous name ("Hamilton, NJ") returns the
   candidates with their counties and searches nothing.
3. **Fetch.** Send RentCast only the place, sale or rent, and the price range (up to the stretch
   ceiling). One broad query per area means more searches share a cached answer. A fresh cached
   answer (under 12 hours) is used first. Otherwise the ledger checks the daily and monthly caps, writes a row, and
   only then sends the request. When no request is allowed, an older cached copy is served and the
   result says so. One request returns at most 500 listings and each page is billed, so there is
   no paging: when a response fills the page, the result says the counts come from the first 500
   and suggests a smaller area or price range.
4. **Filter locally**, one filter at a time: property type, bedrooms, bathrooms, size, lot size,
   year built, days on market, HOA fee, and the named towns inside a shared circle. The funnel
   counts what each one removed. A home missing a value for one of these (land with no bedroom
   count) is removed, as RentCast would; the funnel counts those as `missing_removed`.
5. **Enrich** the homes that pass every hard filter: straight-line distance to the nearest park,
   grocery, school, transit stop and so on, and a quiet-street check from the nearest road's class
   and the distance to a major road. One cached Overpass query per area per kind of place.
6. **Score and report.** Rank by soft criteria, label homes above the price maximum but under the
   stretch ceiling, build the funnel and the criteria report, and return the top homes. Image URLs
   and other widget-only data go in `_meta`, not in what the model reads.

## 4. Compared with the big home-search apps

Zillow, Redfin and Realtor.com each have an app that ChatGPT can use. On 2026-12-11 (US Pacific time) we ran the same
searches through each of them once, from the Codex CLI. These are the results of **that one test
run**; the apps change, and a second run could differ.

They win clearly on what matters most to most people: **coverage** (full MLS-scale inventory;
RentCast, our source, is not the full MLS), **photos and descriptions** (we have none; see
Trade-offs), and **the number of filters**. Where this server differs is in what happens when a
search has many criteria, and in how much it tells you about what it did.

| | Zillow | Redfin | Realtor.com | This server |
|---|---|---|---|---|
| Tools exposed | 9 | 2 | 13 | 3 |
| Who turns the request into filters | The model, into a large nested schema | Redfin's server, from one free-text string | The model, into about 70 flat parameters | The model, into one flat schema; the server validates it |
| Commute or distance | A filter inside search | Approximated by widening to nearby cities | A separate tool, one property at a time | Straight-line distance to kinds of places, scored |
| Tells the model which filters were applied | No | Yes, and asks it to cite only those | Location only | Yes: every filter, where it ran, and what was scored or unverified |
| What the model sees per listing | Facts and a link | Everything, including 24 to 36 photo URLs | ID and address only | Facts, distances, a one-line reason; images only in widget data |
| Fair housing | Rules in the tool description | A required field; the server refuses | An optional field, rules in the description, a reminder in every result | A required field; the server refuses, and also checks the free text |
| Seattle, 5 criteria | 0 homes | 20, after widening to 7 cities | 0 | Never empty because of a soft criterion (checked on synthetic data). Count on real listings: *placeholder, not measured yet* |
| Seattle, pool + built after 2000 | 0 | 30 | 59 | *Placeholder.* "Pool" is reported as unverified: the listing data has no pool field |
| ... + near a park | 0 | 12 | 1 | *Placeholder* |
| ... + quiet street | 0 | 2 | 0 | *Placeholder* |
| Austin, 3+ beds under $500k | 982 | 30, with the earlier Seattle filters still attached | 407 | *Placeholder.* Each call is stateless, so nothing carries over (checked by the no-leak eval) |
| Marfa, TX under $300k | 44 | 0, with pool, 3 beds and garage carried over from earlier searches | 38 | *Placeholder* |

The "This server" counts are left as placeholders on purpose: tonight the server runs on synthetic
listings, and a count from made-up data would not be comparable. They will be filled in from a run
on real RentCast data.

## 5. Eval results

From [evals/RESULTS.md](evals/RESULTS.md), generated by `pnpm evals`. How the evals work is in
[evals/README.md](evals/README.md).

**Deterministic layer** (runs in CI): each case's expected arguments go through the real tool on the
synthetic fixtures, and every returned home is re-checked against every hard filter, along with the
criteria report and the funnel arithmetic.

| Category | Cases | Passed | Pass rate |
|---|---:|---:|---:|
| Arguments | 32 | 32 | 100% |
| Fair housing | 9 | 9 | 100% |
| No leak between searches | 1 | 1 | 100% |
| Never empty on soft criteria | 1 | 1 | 100% |
| Buyer intake form (made-up persona) | 1 | 1 | 100% |
| **Total** | 44 | 44 | 100% |

**Model layer** (run by hand, capped at 20 runs a day): a real model gets the plain-English request
with only this server's tools, through `codex exec`, and its first `search_homes` call is compared
with the expected arguments. Last run 2026-12-12 (UTC), 18 cases.

| Category | Cases | Passed | Pass rate |
|---|---:|---:|---:|
| Arguments | 9 | 9 | 100% |
| Fair housing | 6 | 5 | 83% |
| No leak between searches | 1 | 1 | 100% |
| Never empty on soft criteria | 1 | 1 | 100% |
| Buyer intake form (made-up persona) | 1 | 0 | 0% |
| **Total** | 18 | 16 | 89% |

The two failures are real findings, not noise:

- **Crime and safety.** Asked for a "safe, low-crime" rental, the model dropped the safety part and
  searched on the rest. The server never sees words it was not sent. The tool description now tells
  the model to pass such wishes through as free text, and the server reports them as not verified
  instead of refusing. Not rerun yet.
- **Persona.** "In the $300s, ideally no more than $450k" was read as a nice-to-have price under
  $400k with no minimum. The case no longer expects a minimum (a buyer's lower number is not a
  requirement), and the tool description now says a stated budget ceiling goes in `price.max`, a
  stretch in `price_stretch_max`, and that move-in timing is not a criterion. Not rerun yet.

## 6. Security and cost controls

Nothing may cost money by surprise. Every paid or limited service is off or free by default, and
turning one on or raising a cap is a config change, never a code default.

| Service | Brake in the code | Default |
|---|---|---|
| RentCast listings (billed per request past the free allowance; RentCast never cuts a key off) | Request ledger in SQLite. A row is written **before** each request, so a crash still counts. Rolling 31-day cap (covers any billing month) and rolling 24-hour cap; when either is hit, the client serves cached data only and the result says so. Responses cached 12 hours by normalized query, and identical requests in flight share one call. Home details never spend a request. | `RENTCAST_ENABLED=false`, 50 a month, 15 a day |
| Google Street View images | Feature flag and daily cap in config. The image route is not built yet: images are placeholders. *(PR #9 adds the stub route, which answers 404 while the flag is off.)* | Off |
| OpenStreetMap Overpass (free, but rate-limited) | Answers cached 30 days; one request at a time with a pause between; a timeout; backs off after a failure; a descriptive User-Agent. When it fails, the criterion is reported as unverified instead of failing the search. | On in `DATA_MODE=live`; unused in fixtures mode |
| Model evals (`codex exec`) | Every run is written before it starts to a per-user ledger outside the repo (`~/.local/state/mcp-home-search/`), under a lock; the runner stops at 20 runs in any 24 hours. Never runs in CI. | Run by hand |
| Login mail | *(PR #8)* Caps per day, per address and per IP; dev mode prints the code to the log and sends nothing. | Login off (`AUTH_REQUIRED=false`) |

`pnpm usage` prints the RentCast ledger's counts next to the caps (rolling 31 days and 24 hours) and the count for the current billing period (`RENTCAST_BILLING_DAY`). It opens the database read-only, needs no key, and refuses when there is no ledger in `DATA_DIR` rather than report zero; run it with the server's settings, since the caps shown are the shell's. RentCast's dashboard is the authority: the ledger cannot see requests made elsewhere with the same key.

Other controls:

- **Tests cannot reach the network.** `tests/setup/no-network.ts` blocks every non-loopback
  connection, DNS lookup and fetch, and fails the test even if the code catches the error.
- **Default data is synthetic.** `DATA_MODE=fixtures` serves made-up listings and made-up map
  measurements with no key and no network. Every result then says `synthetic_data: true`.
- **Host allowlist** on every route but `/healthz` (DNS rebinding protection). The app binds
  `127.0.0.1` and is meant to be reached through a tunnel.
- **Stateless and read-only.** A fresh MCP server per request; the shared services hold only caches
  and the ledger. All tools are marked read-only.
- **Fair housing.** `mentioned_protected_characteristics` is required; the server refuses when it is
  not empty and when steering wording shows up in the free text. It never strips the trait and
  searches on the rest. Household context ("three adults", "VA loan") is not steering. A wish for a
  "safe" or "low-crime" area is passed through as free text: the search runs on the rest, and the
  criteria report lists safety as not verified (no crime data, no neighborhood ratings) with a
  pointer to local police department data.
- **Input validation** with zod on every tool, and output schemas on every tool.
- **Secrets** only as environment variables at run time, never in the repo. CI runs gitleaks.
- **Login** *(PR #8)*: email one-time codes and OAuth for ChatGPT and Claude through better-auth,
  an allowlist from config, behind `AUTH_REQUIRED` (off by default).

### Usage page (`/stats`)

A plain server-rendered page with no script: searches per day (and how many were refused or needed
a question), the cache hit rate, RentCast requests used against the monthly and daily caps (with
requests per day), how many free-text wishes came up, and the most common known criteria the server
could not measure, which is the list of data to add next.

- **What the usage log keeps**, per UTC day and nothing finer: the number of searches by outcome
  (searched, refused, asked a question); listing lookups by source (live, cache, fixture, nothing);
  the number of free-text wishes (the user's own words in `other_criteria`), as a number only; and
  how often each known criterion the server could not measure came up, by its label ("quiet street",
  "within # mi of a park"). Those labels are built by the server from a fixed list, never typed by a
  user; they appear on the page after at least 2 searches. RentCast request counts come from the
  request ledger.
- **What it does not keep:** the user's own words (not even shortened or masked), any single search,
  who searched, IP addresses, places searched, or times of day. An earlier version stored free-text
  wishes; a migration deletes them (and overwrites the freed space in the database file) the first
  time the new version starts.
- **Off by default** (`STATS_ENABLED=false`): `/stats` then returns 404. It answers only on the exact
  path `/stats` (not `/STATS` or `/stats/`). It is meant to sit behind Cloudflare Access, not behind
  the app's own login. To turn it on:
  1. In Cloudflare Zero Trust, add a self-hosted Access application for the tunnel's hostname that
     covers both the path `/stats` and `/stats/*`, with a policy that allows only you.
  2. Copy that application's **Audience (AUD) tag** (the application's Overview tab) and your team
     domain (`<team>.cloudflareaccess.com`, shown in Zero Trust under Settings).
  3. Set `STATS_ENABLED=true`, `ACCESS_TEAM_DOMAIN=<team>.cloudflareaccess.com` and
     `ACCESS_AUD=<the AUD tag>`. Neither value is a secret.

  While it is on, the app verifies the `Cf-Access-Jwt-Assertion` token on every request: its RS256
  signature against the team's public keys (fetched from
  `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` and cached for an hour), its issuer,
  its audience and its expiry. A missing or invalid token gets 403; if the keys cannot be fetched,
  503. The server refuses to start with `STATS_ENABLED=true` and either value missing.
  `STATS_REQUIRE_ACCESS_HEADER=false` drops the check, for viewing the page on your own machine only.
- In fixtures mode the totals live in memory and reset when the server restarts.

## 7. Trade-offs and what comes next

Trade-offs made on purpose:

- **No photos or descriptions.** RentCast has neither. Criteria that live in descriptions ("updated
  kitchen", "fenced yard") show up as unverified, and the listing link is the way to check. The
  report says so rather than guessing. No scraping, and no searching the web for photos.
- **Missing home features.** Stories, basement, garage and pool are not in the listing data. They
  are reported as unverified, not filtered.
- **Coverage.** RentCast is not the full MLS; some homes on the big apps will be missing.
- **Straight-line distance**, not drive or walk time. "30 minutes from downtown" can only be
  approximated by miles, and is reported as an approximation.
- **The funnel and RentCast.** Only the place, listing type and price go to RentCast; every other
  filter runs on this server, so the funnel shows what each one removed. Broader queries are cached
  and reused across searches in the same area, but a busy area reaches RentCast's 500-listing page
  limit sooner.
- **One page of 500 per query, no paging.** Each page is billed. When a query fills the page, the
  result says the counts come from the first 500 listings and suggests narrowing the area or price.
- **Daily totals only on `/stats`**, so there is no per-user view. That is deliberate.

What comes next, roughly in order:

1. Record real RentCast fixtures (about 15 requests), rerun the evals on them, and fill in this
   server's column in the comparison table.
2. Fix the two model-layer findings in the tool description and rerun those cases.
3. Deploy behind the tunnel, turn on login, and test in new chats in both ChatGPT and Claude.
4. A photo and description source, which closes the biggest gap.
5. More enrichment: drive and walk times from a routing service, school data, noise.
6. The map in the widget, and Street View images behind their own cap.

## 8. How this maps to job search

The pattern is not specific to homes: pull listings from a source you do not control, enrich them,
search your own copy, and be honest about the gaps. A job-search site does the same with postings.

| Homes | Jobs |
|---|---|
| RentCast listings, cached, behind a request ledger and caps | Job postings from boards and company career pages, cached and refreshed on a schedule |
| Hard criteria: place, price, bedrooms | Hard criteria: location or remote, salary floor, seniority, visa sponsorship |
| Soft criteria: near a park, quiet street, a pool would be nice | Soft criteria: tech stack, team size, "ideally a four-day week" |
| Enrichment from OpenStreetMap: distances, road class | Enrichment: commute time, company size and funding, salary bands parsed from the text |
| "Pool" is unverified: the listing has no such field | "No on-call" is unverified: the posting does not say |
| The funnel: 412 match price and beds, 38 built after 2000 | 412 match remote and salary, 38 use the stack, 3 mention a four-day week |
| Fair housing: refuse steering by protected traits | Employment law: never filter on age, gender or other protected traits of the people involved |
| Stateless calls, so no filter leaks into the next search | The same: a refinement restates every criterion |
| Most common unverified criteria on `/stats` | Most common unverified criteria tell you which data to add next |

## Run it locally

Needs Node 22 or later and pnpm (versions pinned in `mise.toml`).

```sh
pnpm install
pnpm dev            # http://127.0.0.1:3000/mcp, reloads on change
# or
pnpm build && pnpm start
```

- `GET /healthz` returns 200.
- `POST /mcp` is the MCP endpoint (Streamable HTTP, stateless, JSON responses).
- `GET /stats` is the usage page, off unless `STATS_ENABLED=true` (see above).
- Settings come from environment variables; see `.env.example` and `src/config.ts`. Every paid
  feature is off by default.
- `FIXTURES_DIR` says where the RentCast fixtures live (default: the synthetic set in
  `fixtures/rentcast/`). Fixtures mode reads it, and `pnpm record-fixtures --yes` writes to it, so
  real recorded listings can stay in a private directory outside this public repo:
  `FIXTURES_DIR=/some/private/dir pnpm record-fixtures --yes` (with the RentCast key injected at
  run time), then `FIXTURES_DIR=/some/private/dir pnpm dev`.

Quick check with curl:

```sh
curl -s http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

To see the usage page locally:

```sh
STATS_ENABLED=true STATS_REQUIRE_ACCESS_HEADER=false pnpm dev
# then open http://127.0.0.1:3000/stats
```

## Checks

```sh
pnpm check          # lint, typecheck, tests, build
```

Tests cannot reach the network: `tests/setup/no-network.ts` blocks every connection that is not to
loopback, and fails any test that tries.

## Evals

```sh
pnpm evals          # deterministic layer: pass-rate table, writes evals/RESULTS.md
pnpm evals --model  # also asks a real model through the Codex CLI (capped, never in CI)
```

The latest pass rates are in [evals/RESULTS.md](evals/RESULTS.md). How the evals work is in
[evals/README.md](evals/README.md).

## Deploy

Production runs as a container on a small server behind a Cloudflare Tunnel. The pieces:

- `Dockerfile`: multi-stage build, runs as a non-root user, health check on `/healthz`.
- `compose.prod.yml`: the app on the host's `127.0.0.1:8787` only, SQLite data in a bind-mounted
  directory, restart policy, log size limits, a read-only filesystem. Its environment comes from
  an env file written at deploy time, never from this repo.
- `scripts/deploy.sh`: run by the maintainer from a laptop. It deploys only a commit on `main`
  whose CI passed, builds the image from that commit, ships it over ssh, and runs
  `scripts/deploy-box.sh` on the server, which backs up the database, starts the new release,
  health-checks it and puts the previous release back if it is unhealthy. `--plan`, `--status`
  and `--rollback` are there too; `scripts/deploy.sh --help` has the details.
- `scripts/backup-sqlite.sh`: an online SQLite backup (`sqlite3 .backup`), checked with
  `PRAGMA integrity_check`, with rotation.

`tests/deploy/run.sh` exercises all of it against the local Docker with a fake ssh (no server):
first deploy, a broken release that must roll back, a good one, and `--rollback`. CI runs it.

## License

[MIT](LICENSE), © 2026 Rocco Balsamo.
