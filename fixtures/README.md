Recorded or synthetic API responses for tests and evals. No personal details.

## `rentcast/`

One RentCast listings response per query in `src/rentcast/plan.ts`. The files
committed now are **synthetic**: `"synthetic": true`, every home, address, agent, office and MLS
number made up, contacts on `example.com` and 555-01xx numbers. They follow RentCast's documented
listing schema. Regenerate them with `pnpm fixtures:synthetic` (deterministic).

`pnpm record-fixtures --yes` replaces them with real responses (see `scripts/README.md`). Recorded
files have `"synthetic": false` and agent and office contact details removed.

Each query is the broad one a search sends: place, sale or rental, Active, 500 listings, nothing
else. Searches add at most a price range; bedrooms, size, type and the other filters run on the
server, and the synthetic sets contain homes that each of those filters removes. Set `FIXTURES_DIR`
to record into, and read from, a directory outside this repo instead.

## `overpass/` (OpenStreetMap, through the Overpass API)

Map data © OpenStreetMap contributors, available under the Open Database License (ODbL).

- `austin-roads.json`: real roads around three made-up homes in Austin, Texas (see
  `scripts/overpass-fixture-homes.ts`), from one Overpass query over a box in Barton Hills and
  South Lamar. Trimmed to the ways within 450 m of the homes, keeping only the `highway`, `name`
  and `ref` tags. Tests serve these elements as the answer to the roads query for those homes.
- `busy-502.json`, `busy-504.json`, `broken-200-html.json`: real failure answers from public
  Overpass servers (at capacity, too busy, and an HTML error page sent with status 200). Tests
  use them to check the fallback to "unverified, enrichment unavailable".

Nearby-place tests (parks, groceries and so on) use small synthetic answers written in the tests.
To record real ones, run `pnpm tsx scripts/record-overpass-fixtures.ts --yes` by hand (about five
requests to a shared, free service; never in CI). It writes `overpass/austin.json` in the
`{ query, status, body }` format that `tests/helpers/overpassReplay.ts` replays by exact query.
