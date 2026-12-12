import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ENRICHMENT_UNAVAILABLE, measureQuietStreet, roadsQuery, type QuietMeasured } from '../../../src/enrich/index.js'
import { AUSTIN_FIXTURE_FILE, AUSTIN_FIXTURE_HOMES } from '../../../scripts/overpass-fixture-homes.js'
import { loadRecordings, overpassJson, replayFetch, testClient } from '../../helpers/overpassReplay.js'

// Quiet street against real OpenStreetMap roads in Austin, Texas, from the file the recorder
// (scripts/record-overpass-fixtures.ts) writes. Be clear about what this is: the roads are real, but
// the current file was recorded with a broader box query (motorway, trunk, primary, secondary,
// tertiary and residential only: no ramps, unclassified roads or living streets), not with
// roadsQuery. The test serves those elements as the answer to roadsQuery, so the query itself is
// synthetic here. Ramps and unnamed roads are covered by the synthetic tests in quietStreet.test.ts.
// Re-recording with the script replaces the file with a real roadsQuery answer.
interface RoadsFixture { recordedQuery: string, elements: unknown[] }
const roads = JSON.parse(readFileSync(AUSTIN_FIXTURE_FILE, 'utf8')) as RoadsFixture

// The client sorts homes by position before building the query, so do the same here.
const sorted = [...AUSTIN_FIXTURE_HOMES].sort((a, b) => a.lat - b.lat || a.lon - b.lon)
const recordings = [{ query: roadsQuery(sorted), status: 200, body: JSON.parse(overpassJson(roads.elements)) }]
const servedAs = roads.recordedQuery === roadsQuery(sorted) ? 'the recorded roadsQuery answer' : 'real roads from a broader query, served as the roadsQuery answer'

describe('the Austin roads fixture', () => {
  it('is the file the recorder writes, and says which query produced it', () => {
    expect(AUSTIN_FIXTURE_FILE).toBe('fixtures/overpass/austin-roads.json')
    expect(existsSync(AUSTIN_FIXTURE_FILE)).toBe(true)
    expect(typeof roads.recordedQuery).toBe('string')
    expect(roads.elements.length).toBeGreaterThan(0)
  })
})

describe(`quiet street on real Austin roads (${servedAs})`, () => {
  it('scores a home on a residential street far from a highway as quiet, and one on a primary road as not', async () => {
    const replay = replayFetch(recordings)
    const result = await measureQuietStreet(testClient({ fetch: replay.fetch }), AUSTIN_FIXTURE_HOMES)
    expect(replay.calls).toHaveLength(1)
    expect(result.status).toBe('measured')

    const quiet = result.homes['austin-quiet'] as QuietMeasured
    expect(quiet).toMatchObject({ status: 'measured', quiet: true })
    expect(quiet.road).toMatchObject({ name: 'Cliffside Drive', roadClass: 'residential', matchedBy: 'address' })
    expect(quiet.nearestMajorRoad).toBeNull()

    const primary = result.homes['austin-primary'] as QuietMeasured
    expect(primary).toMatchObject({ status: 'measured', quiet: false })
    expect(primary.road).toMatchObject({ name: 'South Lamar Boulevard', roadClass: 'primary', matchedBy: 'address' })

    const nearMajor = result.homes['austin-near-major'] as QuietMeasured
    expect(nearMajor).toMatchObject({ status: 'measured', quiet: false })
    expect(nearMajor.road).toMatchObject({ name: 'Goodrich Avenue', roadClass: 'residential' })
    expect(nearMajor.why).toMatch(/South Lamar Boulevard \(primary\)/)

    expect(result.matching).toBe(1)
  })

  it('a second identical search is answered from the cache', async () => {
    const replay = replayFetch(recordings)
    const client = testClient({ fetch: replay.fetch })
    await measureQuietStreet(client, AUSTIN_FIXTURE_HOMES)
    const again = await measureQuietStreet(client, [...AUSTIN_FIXTURE_HOMES].reverse())
    expect(again.fromCache).toBe(true)
    expect(replay.calls).toHaveLength(1)
  })

  it.each([
    ['busy-502.json', 'the server at capacity (502)'],
    ['busy-504.json', 'the server too busy (504)'],
    ['broken-200-html.json', 'an HTML error page sent as 200']
  ])('falls back to "unverified, enrichment unavailable" on the recorded %s answer: %s', async (file) => {
    // Serve the recorded failure for the roads query.
    const failure = loadRecordings(`fixtures/overpass/${file}`)[0]!
    const replay = replayFetch([{ ...failure, query: roadsQuery(sorted) }])
    const result = await measureQuietStreet(testClient({ fetch: replay.fetch }), AUSTIN_FIXTURE_HOMES)
    expect(result).toMatchObject({ status: 'unverified', reason: ENRICHMENT_UNAVAILABLE, matching: 0 })
    for (const home of AUSTIN_FIXTURE_HOMES) {
      expect(result.homes[home.id]).toEqual({ status: 'unavailable', reason: ENRICHMENT_UNAVAILABLE })
    }
  })
})
