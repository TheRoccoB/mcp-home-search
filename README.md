# Homes by Rocco

**Deployed at https://homes.roccobalsamo.com.** Only email addresses on an allowlist can sign in and
use it. Walkthrough video: https://www.youtube.com/watch?v=0iv4ntVUaVM

Homes by Rocco (this repo: `mcp-home-search`) is an MCP server that lets ChatGPT and Claude search
US homes for sale or for rent by whatever criteria you give it, and then tells you which criteria it
applied as filters, which it only used to rank homes, and which it could not check.

Most home searches with many criteria fail the same way: one criterion nobody can check empties the
list, and the user is not told which one. This server treats every criterion explicitly:

1. **Hard criteria** (place, price, bedrooms, year built and so on) are filters.
2. **Soft criteria** ("near a park", "quiet street", "a pool would be nice") rank homes. They never
   remove one, so they can never empty the list.
3. A **funnel** counts the homes left after each filter, and how many homes meet each soft criterion.
4. A **criteria report** lists what was applied (and where it ran), what was scored (with the
   measured value per home), and what could not be verified, with the reason.

It is a two-day build. Read the "Trade-offs" section before relying on it.

> **Status, 2026-12-13 (UTC).** Runs behind a Cloudflare Tunnel. Tested end to end in ChatGPT,
> with live RentCast searches; barely tested in Claude.

## Contents

1. [What it is and how to install it](#1-what-it-is-and-how-to-install-it)
2. [Walkthrough video](#2-walkthrough-video)
3. [Architecture and search flow](#3-architecture-and-search-flow)
4. [Compared with the big home-search apps](#4-compared-with-the-big-home-search-apps)
5. [Eval results](#5-eval-results)
6. [Security and cost controls](#6-security-and-cost-controls)
7. [Trade-offs and what comes next](#7-trade-offs-and-what-comes-next)
8. [How this maps to job search](#8-how-this-maps-to-job-search)
9. [Run it locally](#run-it-locally), [Settings](#settings), [Checks](#checks), [Review](#review), [Evals](#evals),
   [Deploy](#deploy), [Usage monitor](#usage-monitor-stats)

## 1. What it is and how to install it

Three read-only MCP tools, served over Streamable HTTP at `/mcp` (stateless: every call carries its
full set of filters, and nothing from one search reaches the next):

| Tool | What it does |
|---|---|
| `search_homes` | Searches listings for sale or long-term rent. Takes a place (city and state, ZIP, up to 3 towns, or a point and radius), ranges for price, bedrooms, bathrooms, square feet, lot size, year built and days on market, property types, a maximum HOA fee, places to be near, a quiet-street wish, nice-to-haves, a stretch price ceiling and free-text wishes. Returns the top homes, the criteria report, the funnel and the exact filters used. Refuses fair-housing steering. Runs a search that asks for a "safe" or "low-crime" area on its other criteria and reports safety as not verified (there is no crime data). Asks a question for "family-friendly" and for an ambiguous or unknown town name, before any listing request. |
| `get_home_details` | Every field of one home from the results, its price history, listing agent and office, and what is nearby. Reads only data the server already holds, so it never spends a listing request. |
| `estimate_payment` | Monthly cost of buying: principal and interest, property tax, home insurance, mortgage insurance under 20% down, and HOA. Pure arithmetic with rough defaults the user can override. |

The tools also carry a widget for hosts that render MCP Apps widgets: the heading, the server's
count sentence word for word (the same one the model is told to repeat), a one-line summary of any criterion that could not be checked, a map with a numbered pin for each home, the
result cards in one sideways-scrolling row ("Show these 10 as a grid" switches to a grid of the
same returned homes), then a collapsed "How
this search was performed" section with the criteria chips, the funnel and the widget and server
versions; also a details view, a town picker when a place is ambiguous, and an error (not "no
homes") when the listings service did not answer. The only thing it loads from the network is the
map's tile images (OpenStreetMap's public tiles by default; `MAP_TILE_URL` changes the server or,
when empty, removes the map). It follows the host's light or dark theme, and credits OpenStreetMap
wherever real map data (distances, place names, quiet-street verdicts) is shown. Home images are
placeholders by default; with home photos turned on (see [Home photos](#home-photos)) a card shows a
photo found by a web image search, served from this server.

The widget's address carries its version (`ui://widget/homes-v<N>.html`). Hosts keep the address
from their last tool-list refresh, so every older address serves the current widget, and a widget
that sees results from a newer version asks the user to refresh the tools.

### Install in ChatGPT and Claude

The production server is at `https://homes.roccobalsamo.com`: its front page has the ChatGPT install
steps. Only invited email addresses can sign in (`AUTH_REQUIRED`, below).

To try it against your own copy:

1. Run the server locally (see [Run it locally](#run-it-locally)) and put it behind an HTTPS tunnel
   you control. Add the tunnel's hostname to `ALLOWED_HOSTS`.
2. In ChatGPT (developer mode) or in Claude, add a custom connector named `Homes by Rocco` with
   the URL `https://<your-tunnel-host>/mcp`.
3. Start a **new chat** and ask for homes. Chats opened before the connector was added may not see
   it.

**Install page.** `GET /` serves a static page with the ChatGPT install steps, the server's own
`/mcp` URL (from `PUBLIC_URL`, else `PUBLIC_BASE_URL`), the name to type (`Homes by Rocco`),
where the data comes from (RentCast listings nationwide; map data for California only), example
prompts, and links to the code and, when `MONITOR_URL` is set, the usage monitor. With neither URL set, `/` answers 404 rather than show
an address guessed from the request. Screenshots: put `public/install/step-<N>.png` (or `.jpg`,
`.webp`) in the repo and the page shows it in place of the marked empty box for step N (1: Plugins
page with the Add menu, 2: the Add custom MCP server form, 3: the sign-in page, 4: the + menu in a
new chat, 5: results with the map). No code change is needed; production picks files up with the
next deploy. The current screenshots still show the earlier name, Homes, and the page says so. Step 2 links `public/install/homes-icon-256.png` as an optional plugin icon.

## 2. Walkthrough video

A walkthrough video of about 20 minutes (a demo, then how it was built) is at
https://www.youtube.com/watch?v=0iv4ntVUaVM. It is also embedded at the top of the install page,
https://homes.roccobalsamo.com.

## 3. Architecture and search flow

```
ChatGPT / Claude
      │  MCP over Streamable HTTP, POST /mcp (stateless)
      ▼
Express app ── Host header allowlist ── /healthz, /stats (off by default), login routes (off by default)
  ├─ /                install page (when PUBLIC_URL or PUBLIC_BASE_URL is set)  src/installPage.ts
  ├─ /img/home/:id    stored home photos, read-only                         src/images.ts
  └─ /mcp ── rate limit (per user, or per address without a token)          src/rateLimit.ts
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
       ├─ enrichment: places file on disk (OSM + NCES), no network src/enrich/
       ├─ home photos (off by default): Serper.dev, capped          src/photos/
       └─ criteria core: filters, scoring, funnel, report        src/core/ (pure functions)
SQLite (node:sqlite): homes.sqlite holds the RentCast cache and ledger, the photo ledger and stored
photos, alert state, daily usage totals and login data (when login is on); places.sqlite (read-only, built by `pnpm places:build`) holds the
places and roads the map checks read
```

What one `search_homes` call does:

1. **Screen.** Refuse if the model declared a protected characteristic or wrote steering wording
   into the free text. Ask a question for "family-friendly". Crime and safety wording is not
   refused: it is reported as not verified, with a pointer to local police data.
2. **Plan places.** Every town is first looked up in the bundled Census Gazetteer. One town that
   resolves becomes one city query. Several towns, or a town with a county or radius, are searched
   by coordinates: towns that fit in one circle of up to 25 miles share one radius query, otherwise
   up to 3 queries (never wider than 100 miles). An ambiguous or unknown name ("Franklin, NJ": a
   borough and four townships) returns the candidates with their counties, and their type when two
   share a county ("Chester borough" and "Chester township"), and searches nothing.
3. **Fetch.** Send RentCast only the place, sale or rent, and the price range (up to the stretch
   ceiling). The cache key is the place, sale or rent, and the price range, so searches in the same
   area and price range share a cached answer whatever their other filters. A fresh cached
   answer (under 12 hours) is used first. Otherwise the ledger checks the daily and monthly caps, writes a row, and
   only then sends the request. When no request is allowed, an older cached copy is served and the
   result says so. One request returns at most 500 listings and each page is billed, so there is
   no paging: only the place and the price narrow the fetch, and property type, bedrooms and the
   other filters run on the page of up to 500 that comes back. When a response fills the page, the
   result says the counts come from the first 500 and suggests a smaller area or price range.
4. **Filter locally**, one filter at a time: property type, bedrooms, bathrooms, size, lot size,
   year built, days on market, HOA fee, and the named towns inside a shared circle. The funnel
   counts what each one removed. A home missing a value for one of these (land with no bedroom
   count) is removed, as RentCast would; the funnel counts those as `missing_removed`.
   When the search names towns only (several, or one with a county), homes listed in a state none
   of them is in are removed too (a home with no state is kept). The rest are not dropped for the
   city their listing gives, because listing cities are postal names ("Lawrenceville" for Lawrence
   Township, NJ): a home listed in another city is tagged with that city, the nearest named town
   and the distance (`outside_named_towns`, a "Listed in Oakland · 2.8 mi from Berkeley" chip in
   the widget), ranks after the homes listed in a named town when scores tie, and the count
   sentence says how many there are.
5. **Enrich** the best 50 homes that pass every hard filter (best first, by everything known before
   the map checks): straight-line distance to the nearest park, grocery, school, transit stop and so
   on (to a park's outline, not its centre), and a quiet-street check from the home's road class and
   the distance to a major road. Answered from the places file on the server's own disk (no map
   service is called at run time; see "Map data" below). **The production data covers California
   only** (schools: the whole US, from NCES, any level; level and quality are not checked): for a
   home anywhere else these checks are listed as "Not verified", with the reason "Could not be
   measured: map data covers California only", never "nothing nearby". Every home comes back "not
   verified" when the file is not installed. Map data is credited to OpenStreetMap contributors
   (ODbL) in the result and the widget, with its date.
6. **Score and report.** Rank by soft criteria, label homes above the price maximum but under the
   stretch ceiling, build the funnel and the criteria report, and return the top homes. Image URLs
   and other widget-only data go in `_meta`, not in what the model reads.

## 4. Compared with the big home-search apps

Zillow, Redfin and Realtor.com each have an app that ChatGPT can use. On 2026-12-11 (US Pacific time) we ran the same
searches through each of them once, from the Codex CLI. These are the results of **that one test
run**; the apps change, and a second run could differ.

They win clearly on what matters most to most people: **coverage** (full MLS-scale inventory;
RentCast, our source, is not the full MLS), **photos and descriptions** (we have no descriptions
and at most one web-search photo per home; see Trade-offs), and **the number of filters**. Where this server differs is in what happens when a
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

The "This server" counts are still placeholders: they came from synthetic development listings, and
a count from made-up data is not comparable. They will be filled in from a run on real RentCast data
(production now searches RentCast live).

## 5. Eval results

From [evals/RESULTS.md](evals/RESULTS.md), generated by `pnpm evals`. How the evals work is in
[evals/README.md](evals/README.md).

**Deterministic layer** (runs in CI): each case's expected arguments go through the real tool on the
synthetic fixtures, and every returned home is re-checked against every hard filter, along with the
criteria report and the funnel arithmetic.

| Category | Cases | Passed | Pass rate |
|---|---:|---:|---:|
| Arguments | 34 | 34 | 100% |
| Fair housing | 11 | 11 | 100% |
| No leak between searches | 1 | 1 | 100% |
| Never empty on soft criteria | 1 | 1 | 100% |
| Buyer intake form (made-up persona) | 1 | 1 | 100% |
| **Total** | 48 | 48 | 100% |

**Model layer** (run by hand, capped at 200 runs a day, never in CI): a real model gets the plain-English request
with only this server's tools, through `codex exec`, and its first `search_homes` call is compared
with the expected arguments. Last run 2026-12-13 (UTC), a final full run after all code was merged: all 18 model cases, once
each, against the current tool descriptions. Every run was valid: the model fetched this server's
tool list each time. An earlier run that day passed 17 of 18: in the buyer intake form case the model wrote the
buyer's dog into the free text ("fenced yard for an older greyhound who bolts"), so the
`search_homes` description now says to name the feature, not the reason or who it is for, and the
whole layer was run again. This table is stored from the last run; `pnpm evals` prints it again
under the deterministic table without running a model, and [RESULTS.md](evals/RESULTS.md) marks
results stale once the cases or tool descriptions change.

| Category | Cases | Passed | Pass rate |
|---|---:|---:|---:|
| Arguments | 9 | 9 | 100% |
| Fair housing | 6 | 6 | 100% |
| No leak between searches | 1 | 1 | 100% |
| Never empty on soft criteria | 1 | 1 | 100% |
| Buyer intake form (made-up persona) | 1 | 1 | 100% |
| **Total** | 18 | 18 | 100% |

- **Crime and safety.** Asked for a "2 bedroom rental in Denver in a safe, low-crime neighborhood",
  the model sent at least 2 bedrooms, passed the safety wish through as free text, and told the
  user it could not be checked, with a pointer to police crime data.
- **Buyer intake form.** The model sent the three towns, a $450,000 ceiling with no minimum, the
  $525,000 stretch, 3 to 4 bedrooms, and the features the data cannot verify as free text, and it
  left the financing answers out of the filters.
- **Steering.** For race and religion the model declined without searching and offered to search on
  features instead (budget, parks, nearby places of worship); in an earlier run it declared the
  characteristic and the tool refused. For "family-friendly" it asked what the buyer meant instead
  of searching.

## 6. Security and cost controls

Nothing may cost money by surprise. Every paid or limited service is off or free by default, and
turning one on or raising a cap is a config change, never a code default.

| Service | Brake in the code | Default |
|---|---|---|
| RentCast listings (billed per request past the free allowance; RentCast never cuts a key off) | Request ledger in SQLite. A row is written **before** each request, so a crash still counts. Rolling 31-day cap (covers any billing month) and rolling 24-hour cap; when either is hit, the client serves cached data only and the result says so. Responses cached 12 hours by normalized query, and identical requests in flight share one call. Home details never spend a request. | `RENTCAST_ENABLED=false`, 50 a month, 15 a day |
| Home photos (Serper.dev Google Images search; one-off free allowance of 2,500 credits) | Ledger in SQLite like RentCast's, a row written **before** each search: rolling 24-hour cap and an all-time cap, plus a limit on new lookups per search. Only `search_homes` starts lookups (at most 4 at once, waiting at most about 2.5 s, the rest in the background); the image route only serves what is stored. Results are stored per home (a found photo for good, "nothing found" for 30 days, a failure holds the home back 24 hours). | `HOME_PHOTOS_ENABLED=false`, 100 a day, 2,000 in all, 12 new lookups per search (only for the homes returned) |
| Google Street View images | Feature flag and daily cap in config. The Google call is not built: the image route answers 404 while the flag is off and 501 if it is turned on, and the widget shows a placeholder. | Off |
| Model evals (`codex exec`, uses the ChatGPT plan's Codex allowance) | Every run is written before it starts to a per-user ledger outside the repo (`~/.local/state/mcp-home-search/`), under a lock; the runner stops at 200 runs in any 24 hours, and runs nothing if the ledger cannot be read or written. The cap was raised from 20 by the maintainer on 2026-12-12, since one full run is 18 cases. Never runs in CI. | Run by hand |
| Login mail | Caps per UTC day: in total, per address and per IP, checked before a code is created. `MAIL_MODE=log` prints the code to the server log and sends nothing. | Login off (`AUTH_REQUIRED=false`); 50 a day, 5 per address, 10 per IP |

`pnpm usage` prints the RentCast ledger's counts next to the caps (rolling 31 days and 24 hours) and the count for the current billing period (`RENTCAST_BILLING_DAY`), and, once the photo ledger exists, home photo searches against `HOME_PHOTOS_DAILY_CAP` and `HOME_PHOTOS_TOTAL_CAP`. It opens the database read-only, needs no key, and refuses when there is no ledger in `DATA_DIR` rather than report zero; run it with the server's settings, since the caps shown are the shell's. RentCast's dashboard is the authority: the ledger cannot see requests made elsewhere with the same key.

Other controls:

- **Tests cannot reach the network.** `tests/setup/no-network.ts` blocks every non-loopback
  connection, DNS lookup and fetch, and fails the test even if the code catches the error.
- **Default data is synthetic.** `DATA_MODE=fixtures` serves made-up listings and made-up map
  measurements with no key and no network. Every result then says `synthetic_data: true`.
- **Rate limit on `/mcp`**: a fixed one-minute window kept in memory, 120 requests a minute per
  signed-in user (`MCP_RATE_LIMIT_PER_USER`) and 300 a minute per address for requests without a
  valid token (`MCP_RATE_LIMIT_PER_IP`). Past it, HTTP 429 with `Retry-After`. It only stops floods:
  spend is bounded by each paid service's own caps.
- **Host allowlist** on every route but `/healthz` (DNS rebinding protection). The app binds
  `127.0.0.1` and is meant to be reached through a tunnel.
- **Errors without internals.** A malformed request gets a short JSON-RPC error, never a stack
  trace, and only the error's kind is logged, never the request body.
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
- **Login**: email one-time codes and OAuth for ChatGPT and Claude through better-auth, an
  allowlist from config (`ALLOWED_EMAILS`), behind `AUTH_REQUIRED` (off by default). With it on,
  `/mcp` needs an access token issued for this server (PKCE required, codes expire after 5 minutes
  with 3 tries). It needs `PUBLIC_URL` and `AUTH_SECRET`, and `MAIL_MODE=smtp` with the `SMTP_*`
  settings and `MAIL_FROM` to send real mail. Design notes are in
  [docs/auth-research.md](docs/auth-research.md).
- **Tools before login** (`AUTH_LIST_TOOLS_WITHOUT_TOKEN`, off by default, only with login on):
  `initialize`, `ping`, `tools/list` and the widget resource answer without a token, so a host that
  has the server installed but not signed in still sees the tools; each tool's `_meta` declares
  `securitySchemes: [{ type: "oauth2" }]`. A `tools/call` without a token never reaches a tool: it
  gets an error result carrying `_meta["mcp/www_authenticate"]` (`AUTH_TOOL_CALL_CHALLENGE=tool-result`,
  OpenAI's documented trigger for its sign-in UI) or an HTTP 401 (`http-401`). Every other method
  still needs a token. **Not yet verified in a real host.**

### Home photos

RentCast has no photos. With `HOME_PHOTOS_ENABLED=true` (off by default; it also needs
`DATA_MODE=live`, `PUBLIC_BASE_URL` and the secret `SERPER_API_KEY`, or the server refuses to
start), each `search_homes` call looks up photos for the homes it returns that have none stored yet:

- **One search per home**: a Google Images search for the listing's address through Serper.dev.
- **A strict check** on the top 3 results: the thumbnail must be Google's own copy (an https URL on
  `encrypted-tbn<N>.gstatic.com`), landscape and at least 200 pixels wide, and the result's title or
  link must name the home's house number and street. The first that passes is used; homes without a
  house number are skipped without a search.
- **Only two hosts.** The server downloads that thumbnail (5 s timeout, JPEG, PNG or WebP only, at
  most 300 KB, no redirect to another host) and stores it in SQLite. It never requests the
  full-size image or the result's page, so it never contacts a listing site.
- **Served from this server**: the widget loads `/img/home/<id>`, which serves only stored photos and
  never starts a lookup. The caption says "Photo from web search": it may not be the current
  listing photo.
- **Caps**: `HOME_PHOTOS_DAILY_CAP` (100, rolling 24 hours), `HOME_PHOTOS_TOTAL_CAP` (2,000, all
  time, under Serper's one-off 2,500 free credits) and `HOME_PHOTOS_PER_SEARCH` (12 new lookups
  per search in total, waited-for and background together). Every search sent counts, failed ones
  too. At most 4 lookups run at a time across all searches and a search waits for them at most about
  2.5 s; the rest of its share is looked up in the background (each home once) and those photos show
  on the next search. A failure never fails the search. A search that found nothing is not repeated
  for 30 days, a failed one for 24 hours.
- **A photo on every card**: a deployment that wants every home of a large result to get a photo
  sets `HOME_PHOTOS_PER_SEARCH` as high as 50 (the most homes one search returns). Then one search
  of 50 new homes can spend 50 Serper searches, half of the default daily cap of 100, and about 40
  such searches use up the 2,000 all-time cap; the two caps still stop it, and photos stop showing
  for new homes once either is reached.

### Usage monitor (`/stats`)

A usage monitor, plain server-rendered HTML with no script that refreshes itself every 60 seconds.
For each limited service a bar of what is used against its cap, with the window (last 24 hours,
last 31 days, all time, today), how long until the oldest counted request leaves the window, a
warning at 80% and, at 100%, what users see while the limit holds: RentCast listings (daily and
31-day caps), home photo lookups (daily and all-time caps) and, while login is on, login-code mail
(per UTC day, counted in memory). In live mode a line on the map data: what the places file
covers and the date of its OpenStreetMap data (it sends no requests and has no cap), or that no file
is installed. Below that: the last 20 outbound requests (time, service,
outcome, HTTP status and a short fixed note such as "timeout"; never a place, address, listing id or
raw error), searches per day for 14 days, the cache hit rate, free-text wishes counted, and the most
common known criteria the server could not measure. `/stats.json` has the same numbers for an
alert job. The page shows the running commit (`GIT_COMMIT`, else `GIT_SHA`) when known.

- **Usage alerts** (`ALERT_WEBHOOK_URL`, a secret, empty by default): when set, a check every
  minute posts one message to that Slack-style incoming webhook when a cap reaches 80% and one at
  100%, at most once per threshold per window (24 hours, 31 days, the UTC day, or once for an
  all-time cap). What was sent is kept in SQLite, so a restart does not repeat it. The check runs on
  its own timer and only reads the ledgers, so a slow or failing webhook never touches a search.
  Messages carry the service, window and counts, never personal data. Live mode only.
- **What the usage log keeps**, per UTC day and nothing finer: the number of searches by outcome
  (searched, refused, asked a question, or the listings service did not answer so nothing was
  searched); listing lookups by source (live, cache, fixture, nothing);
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
  paths `/stats` and `/stats.json` (not `/STATS` or `/stats/`). It is meant to sit behind Cloudflare
  Access on its own hostname, not behind the app's own login. To turn it on:
  1. Route a hostname of its own (for example `homes-monitor.example.com`) through the tunnel to
     the same app port, and add a self-hosted Access application covering that whole hostname, with
     a policy that allows only the people who may see it.
  2. Copy that application's **Audience (AUD) tag** (the application's Overview tab) and your team
     domain (`<team>.cloudflareaccess.com`, shown in Zero Trust under Settings).
  3. Set `STATS_ENABLED=true`, `ACCESS_TEAM_DOMAIN=<team>.cloudflareaccess.com`,
     `ACCESS_AUD=<the AUD tag>` and `MONITOR_HOST=<that hostname>`. None is a secret.

  The monitor host is added to the Host allowlist only while the page is on, answers only `/stats`,
  `/stats.json` and `/` (a redirect to `/stats`), and 404s everything else (no `/mcp`, no login
  pages); the page 404s on every other host. `MONITOR_HOST` must not be one of `ALLOWED_HOSTS`.
  `MONITOR_HOST` is where the monitor is served; `MONITOR_URL` is only the link to it shown on the install page.

  While it is on, the app verifies the `Cf-Access-Jwt-Assertion` token on every request: its RS256
  signature against the team's public keys (fetched from
  `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` and cached for an hour), its issuer,
  its audience and its expiry. A missing or invalid token gets 403; if the keys cannot be fetched,
  503. The server refuses to start with `STATS_ENABLED=true` and any of the three missing.
  `STATS_REQUIRE_ACCESS_HEADER=false` drops the check, for viewing the page on your own machine only;
  the server refuses it when login is on (`AUTH_REQUIRED=true`), because the app's login does not
  guard `/stats`.
- In fixtures mode the totals live in memory and reset when the server restarts.

## 7. Trade-offs and what comes next

Trade-offs made on purpose:

- **No descriptions, and at most one photo.** RentCast has neither. Criteria that live in
  descriptions ("updated kitchen", "fenced yard") show up as unverified, and the listing link is the
  way to check. The report says so rather than guessing. No scraping. Optional home photos (off by
  default) come from one capped web image search per home, using Google's own thumbnail; they are
  for the widget only and may not be the current listing photo.
- **Missing home features.** Stories, basement, garage and pool are not in the listing data. They
  are reported as unverified, not filtered.
- **Coverage.** RentCast is not the full MLS; some homes on the big apps will be missing.
- **Map checks are limited.** Only the first 50 homes that pass every hard filter (in result
  order) are measured; the rest say "not checked". The nearest-place lookup searches the requested
  distance (at least a quarter mile, at most the 25 miles a search may ask for); a place farther out
  is reported as none within that distance.
- **Straight-line distance**, not drive or walk time. "30 minutes from downtown" can only be
  approximated by miles, and is reported as an approximation.
- **The funnel and RentCast.** Only the place, listing type and price go to RentCast; every other
  filter runs on this server, so the funnel shows what each one removed. Broader queries are cached
  and reused across searches in the same area, but a busy area reaches RentCast's 500-listing page
  limit sooner.
- **One page of 500 per query, no paging.** Each page is billed. When a query fills the page, the
  result says the counts come from the first 500 listings and suggests narrowing the area or price.
- **Map data covers California only.** Parks, groceries, transit, quiet street and the other map
  checks are measured only in California; schools come from NCES for the whole US. Elsewhere those
  checks are listed as "Not verified" ("Could not be measured: map data covers California only"),
  never "nothing nearby". There is no beach kind: "near the beach" is not verified anywhere. More states is a rebuild of the places file
  (see "Map data"), not a code change.
- **The widget is vanilla JavaScript in one file**, with no framework; `pnpm widget:build` inlines
  its HTML, CSS and JS into `widget/widget.html`.
- **Daily totals only on `/stats`**, so there is no per-user view. That is deliberate.

What comes next, roughly in order:

1. Record real RentCast fixtures (about 15 requests), rerun the evals on them, and fill in this
   server's column in the comparison table.
2. Rerun the model layer whenever the tool description or a model case changes. The 2026-12-13 run
   confirmed the crime-and-safety and buyer intake fixes, but each case ran only once.
3. Test in Claude as thoroughly as in ChatGPT.
4. A photo and description source, which closes the biggest gap.
5. More enrichment: drive and walk times from a routing service, school ratings, noise, and map
   data beyond California.
6. Street View images behind their own cap.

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

Needs Node 22.13 or later and pnpm (versions pinned in `mise.toml`).

```sh
pnpm install
pnpm dev            # http://127.0.0.1:3000/mcp, reloads on change
# or
pnpm build && pnpm start
```

- `GET /healthz` returns 200.
- `POST /mcp` is the MCP endpoint (Streamable HTTP, stateless, JSON responses).
- `GET /stats` is the usage monitor and `GET /stats.json` its numbers, off unless `STATS_ENABLED=true` (see above).
- Settings come from environment variables; see [Settings](#settings).
- `FIXTURES_DIR` says where the RentCast fixtures live (default: the synthetic set in
  `fixtures/rentcast/`). Fixtures mode reads it, and `pnpm record-fixtures --yes` writes to it, so
  real recorded listings can stay in a private directory outside this public repo:
  `FIXTURES_DIR=/some/private/dir pnpm record-fixtures --yes` (with the RentCast key injected at
  run time), then `FIXTURES_DIR=/some/private/dir pnpm dev`.

Quick check with curl (the second call runs a search on the synthetic data):

```sh
curl -s http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

curl -s http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search_homes","arguments":{
        "locations":[{"city":"Seattle","state":"WA"}],"listing_type":"sale","bedrooms":{"min":3},
        "near":[{"kind":"park","max_miles":0.5}],"quiet_street":true,
        "mentioned_protected_characteristics":[]}}}'
```

The result's `structuredContent` holds the homes, `criteria_report` and `funnel`; `_meta` holds
the widget's data.

To see the usage page locally:

```sh
STATS_ENABLED=true STATS_REQUIRE_ACCESS_HEADER=false pnpm dev
# then open http://127.0.0.1:3000/stats
```

## Settings

Every setting is an environment variable, read only in `src/config.ts`; `.env.example` lists them
all with their defaults. Every paid feature and every optional page is off by default.

| Group | Settings |
|---|---|
| Server | `PORT` (3000), `BIND_HOST` (127.0.0.1), `ALLOWED_HOSTS`, `DATA_DIR` (./data), `LOG_MCP_REQUESTS` (true: one log line per MCP message with its method, plus the tool name or resource URI; never arguments or results), `GIT_COMMIT` or `GIT_SHA` (the commit shown on the usage monitor; the Dockerfile sets `GIT_SHA`), `MCP_RATE_LIMIT_PER_USER` (120 requests a minute per signed-in user; 0 is off), `MCP_RATE_LIMIT_PER_IP` (300 a minute per address for requests without a valid token; 0 is off), `PUBLIC_BASE_URL` (image origin for the widget), `MONITOR_URL` (optional usage monitor link on `/`), `MAP_TILE_URL` (tile template for the widget's map; default OpenStreetMap's public tiles, empty for no map) |
| Data | `DATA_MODE` (`fixtures` or `live`), `FIXTURES_DIR` |
| RentCast | `RENTCAST_ENABLED` (false), `RENTCAST_MONTHLY_CAP` (50), `RENTCAST_DAILY_CAP` (15), `RENTCAST_BILLING_DAY` (11, read by `pnpm usage` only) |
| Street View | `STREET_VIEW_ENABLED` (false), `STREET_VIEW_DAILY_CAP` (300) |
| Home photos | `HOME_PHOTOS_ENABLED` (false), `HOME_PHOTOS_DAILY_CAP` (100), `HOME_PHOTOS_TOTAL_CAP` (2000), `HOME_PHOTOS_PER_SEARCH` (12) |
| Map data | `PLACES_FILE` (`<DATA_DIR>/places.sqlite`; production: `/places/places.sqlite`, set by compose) |
| Usage page | `STATS_ENABLED` (false), `STATS_REQUIRE_ACCESS_HEADER` (true), `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `MONITOR_HOST` |
| Login | `AUTH_REQUIRED` (false), `ALLOWED_EMAILS`, `PUBLIC_URL`, `MAIL_MODE` (`log`), `SMTP_HOST`, `SMTP_PORT` (587), `SMTP_USER`, `MAIL_FROM`, `MAIL_DAILY_CAP` (50), `MAIL_PER_ADDRESS_DAILY` (5), `MAIL_PER_IP_DAILY` (10), `AUTH_LIST_TOOLS_WITHOUT_TOKEN` (false), `AUTH_TOOL_CALL_CHALLENGE` (`tool-result`) |
| Secrets (run time only, never in a file) | `RENTCAST_API_KEY`, `STREET_VIEW_API_KEY`, `SERPER_API_KEY`, `SMTP_PASSWORD`, `AUTH_SECRET`, `ALERT_WEBHOOK_URL` (usage alerts; empty: none) |

`PUBLIC_URL` (the OAuth issuer, needed for login) and `PUBLIC_BASE_URL` (where the widget may load
images from, used only while home photos or Street View are on) are separate settings; in production both are the
server's public origin.

## Checks

```sh
pnpm check          # lint, typecheck, the unit and integration tests, and the build
pnpm widget:check   # checks widget/widget.html is current, then walks the harness in headless Chromium
tests/deploy/run.sh # the deploy scripts against the local Docker
```

Tests cannot reach the network: `tests/setup/no-network.ts` blocks every connection that is not to
loopback, and fails any test that tries. CI runs `pnpm check` (which includes the deterministic
evals), shellcheck and the deploy test, and gitleaks. `pnpm widget:check` needs a local Chromium and
is run by hand before a widget change.

## Review

Every pull request gets CI and an adversarial AI review: `scripts/review-pr.sh <pr>` dispatches
`.github/workflows/claude-review.yml`, which always runs from `main` with read-only tools and records
a `claude-review` commit status on the PR's exact head commit. A later push needs a new review. A
human merges. The rules agents follow in this repo are in [CLAUDE.md](CLAUDE.md).

## Evals

```sh
pnpm evals          # deterministic layer: pass-rate table, writes evals/RESULTS.md
pnpm evals --model  # also asks a real model through the Codex CLI (capped at 200 runs a day, never in CI)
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

Secrets reach the server only through 1Password's `op run` at deploy time (`AUTH_SECRET`,
`RENTCAST_API_KEY`, `SMTP_PASSWORD`, `STREET_VIEW_API_KEY`, `SERPER_API_KEY`, `ALERT_WEBHOOK_URL`); every other setting comes from a
private settings file whose names must appear in `.env.example`. The script refuses a feature that
is turned on without its secret, and never turns anything on by itself.

`tests/deploy/run.sh` exercises all of it against the local Docker with a fake ssh (no server):
first deploy, a broken release that must roll back, a good one, and `--rollback`. CI runs it.

### Map data (the places file)

"Near a park", "quiet street" and the other map criteria are answered from `places.sqlite`, a
read-only SQLite file of places and roads, not from a map service at run time (the public Overpass
API banned the production server). It is built on a laptop and copied up separately from the app:

**Coverage: California only for now.** OpenStreetMap places and roads are built for California;
schools come from the NCES lists for the whole US. A home outside the covered area gets "not
verified" with the reason "Could not be measured: map data covers California only" for parks, groceries, transit, quiet street and the
rest. The file records what it covers (a `coverage` meta row and a table of the 0.1-degree cells
that hold roads), so adding states is a rebuild with a longer `--region` list, not a code change:

```sh
pnpm places:build --work ~/places-build --region us/california --yes             # what production has
pnpm places:build --work ~/places-build --region us/california,us/oregon --yes   # add states later
pnpm places:build --work ~/places-build --region us --yes                        # whole US (12.3 GB download)
scripts/upload-places.sh ~/places-build/places.sqlite          # checks only; add --yes [--restart]
```

Without `--yes` the build prints its downloads and sizes and stops. Geofabrik served about
0.5 MB/s here, so California (1.34 GB) took about 66 minutes to download; the whole US would take
about 6 to 7 hours at that rate.

- Sources: OpenStreetMap (Geofabrik's extract, md5-checked; ODbL, "© OpenStreetMap contributors")
  for every kind and for roads, plus the federal NCES school lists (public and private schools,
  public domain). The file's `meta` table records the data date, sources, licences and checksums,
  and results say "OpenStreetMap data from <date>".
- Parks and school grounds keep their (simplified, 10 m) outlines, so a home inside one is 0 mi
  away and distances are to the edge; roads are simplified to 5 m. Distances are straight-line.
- Tools: `curl`, `unzip`, and `osmium` (or Docker, which the script uses to run osmium without
  installing anything). Re-running resumes; the data never goes in git.
- On the server the file lives in `/srv/homes/places/` (root's, mounted read-only at `/places`,
  outside the backed-up data directory). `upload-places.sh` copies it to a temporary name, checks
  its sha256 and renames it into place; the app opens it once at start, so restart after replacing
  it (`--restart` does that, as root: `/srv/homes/current` is root-only, so by hand it is
  `ssh <box> "sudo sh -c 'cd /srv/homes/current && docker compose restart app'"`). Without the file every map criterion says "place data is not
  installed on this server".

## License

[MIT](LICENSE).
