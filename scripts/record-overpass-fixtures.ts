// Records real Overpass answers for the Austin fixture homes, for tests to replay.
// Run by hand only:  pnpm tsx scripts/record-overpass-fixtures.ts --yes [--roads-only]
// It makes one request per kind of place plus one for roads (5 today; 1 with --roads-only), one at
// a time, through the same client the server uses. Overpass is free but shared: do not run it in a
// loop or in CI. Recordings are written to fixtures/overpass/austin.json, replacing any recording
// of the same query.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { enrichHomes, OverpassClient, MemoryEnrichmentCache } from '../src/enrich/index.js'
import { AUSTIN_FIXTURE_FILE, AUSTIN_FIXTURE_HOMES, AUSTIN_FIXTURE_REQUEST } from './overpass-fixture-homes.js'

export interface OverpassRecording {
  query: string
  status: number
  body: unknown
}

async function main(): Promise<void> {
  if (!process.argv.includes('--yes')) {
    console.log('This sends up to 5 requests to the public Overpass API. Re-run with --yes to go ahead.')
    process.exit(1)
  }
  const url = process.env.OVERPASS_URL ?? 'https://overpass-api.de/api/interpreter'
  const recordings: OverpassRecording[] = []
  const recordingFetch: typeof fetch = async (input, init) => {
    const response = await fetch(input, init)
    const text = await response.text()
    const query = new URLSearchParams(String(init?.body)).get('data') ?? ''
    let body: unknown = text
    try {
      body = JSON.parse(text)
    } catch {
      // keep the text (an HTML error page)
    }
    recordings.push({ query, status: response.status, body })
    console.log(`  ${response.status} ${text.length} bytes`)
    return new Response(text, { status: response.status, headers: response.headers })
  }

  const client = new OverpassClient({
    enabled: true,
    url,
    fetch: recordingFetch,
    cache: new MemoryEnrichmentCache(),
    minIntervalMs: 3000,
    cooldownMs: 0
  })
  const request = process.argv.includes('--roads-only') ? { quietStreet: true } : AUSTIN_FIXTURE_REQUEST
  const report = await enrichHomes(client, AUSTIN_FIXTURE_HOMES, request)
  console.log(`requests sent: ${client.stats.requests}, failures: ${client.stats.failures}`)
  // Only real JSON answers count: some instances send HTML error pages with status 200.
  const ok = recordings.filter(r => r.status === 200 && Array.isArray((r.body as { elements?: unknown })?.elements))
  if (ok.length === 0) {
    console.log('nothing recorded (no successful answers); the fixture file is unchanged')
    process.exit(1)
  }
  const previous = existsSync(AUSTIN_FIXTURE_FILE)
    ? (JSON.parse(readFileSync(AUSTIN_FIXTURE_FILE, 'utf8')) as { recordings: OverpassRecording[] }).recordings
    : []
  const merged = [...previous.filter(r => !ok.some(n => n.query === r.query)), ...ok]
  writeFileSync(
    AUSTIN_FIXTURE_FILE,
    `${JSON.stringify({ recordedAt: new Date().toISOString(), source: url, recordings: merged }, null, 1)}\n`
  )
  console.log(`wrote ${AUSTIN_FIXTURE_FILE}`)
  console.log(JSON.stringify(report.quietStreet?.homes, null, 2))
}

await main()
