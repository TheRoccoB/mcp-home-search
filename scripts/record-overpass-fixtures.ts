// Records the real Overpass answer to the quiet-street roads query for the Austin fixture homes,
// into the file the tests replay (AUSTIN_FIXTURE_FILE, fixtures/overpass/austin-roads.json).
// Run by hand only:  pnpm tsx scripts/record-overpass-fixtures.ts --yes
// It sends exactly one request, through the same client the server uses (with its caps). Overpass is
// free but shared: do not run it in a loop or in CI. The file is replaced only by a good answer.
import { writeFileSync } from 'node:fs'
import { MemoryEnrichmentCache, OverpassClient, roadsQuery } from '../src/enrich/index.js'
import { AUSTIN_FIXTURE_FILE, AUSTIN_FIXTURE_HOMES } from './overpass-fixture-homes.js'

async function main(): Promise<void> {
  if (!process.argv.includes('--yes')) {
    console.log('This sends 1 request to the public Overpass API. Re-run with --yes to go ahead.')
    process.exit(1)
  }
  const url = process.env.OVERPASS_URL ?? 'https://overpass-api.de/api/interpreter'
  const client = new OverpassClient({ enabled: true, url, cache: new MemoryEnrichmentCache(), cooldownMs: 0 })
  // The same order measureQuietStreet uses, so the recorded query is the one the tests send.
  const sorted = [...AUSTIN_FIXTURE_HOMES].sort((a, b) => a.lat - b.lat || a.lon - b.lon || a.id.localeCompare(b.id))
  const query = roadsQuery(sorted)
  let elements: unknown[]
  try {
    elements = (await client.query(query, { cache: false })).elements
  } catch (error) {
    console.log(`nothing recorded (${(error as Error).message}); ${AUSTIN_FIXTURE_FILE} is unchanged`)
    process.exit(1)
  }
  const fixture = {
    recordedAt: new Date().toISOString(),
    source: url,
    recordedQuery: query,
    note: 'Real OpenStreetMap roads: the Overpass answer to roadsQuery for the Austin fixture homes. '
      + 'Data (c) OpenStreetMap contributors, ODbL.',
    elements
  }
  writeFileSync(AUSTIN_FIXTURE_FILE, `${JSON.stringify(fixture)}\n`)
  console.log(`wrote ${AUSTIN_FIXTURE_FILE} (${elements.length} elements)`)
}

await main()
