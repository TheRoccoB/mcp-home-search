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

## `osm/` (OpenStreetMap)

Map data © OpenStreetMap contributors, available under the Open Database License (ODbL).

- `austin-roads.json`: real roads around three made-up homes in Austin, Texas, recorded from the
  Overpass API over a box in Barton Hills and South Lamar (its `recordedQuery`: motorway to
  residential, no ramps, unclassified roads or living streets), trimmed to the ways within 450 m of
  the homes, keeping only the `highway`, `name` and `ref` tags. `tests/unit/enrich/austin-roads.test.ts`
  writes them into a places file and runs the quiet-street check on it. Ramps and unnamed roads are
  tested with synthetic roads instead.

Nearby-place tests (parks, groceries and so on) write small synthetic places files in the tests.
