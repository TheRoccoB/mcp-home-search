import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { OSM_SOURCE, measureQuietStreet, type EnrichHome, type QuietMeasured, type RoadRow } from '../../../src/enrich/index.js'
import { openPlaces } from './synthetic.js'

// Quiet street against real OpenStreetMap roads in Austin, Texas (fixtures/osm/austin-roads.json,
// © OpenStreetMap contributors, ODbL), written into a places file the way the build writes them.
// The roads were recorded with a box query for motorway, trunk, primary, secondary, tertiary and
// residential ways only (no ramps, unclassified roads or living streets); those are covered by the
// synthetic tests in quietStreet.test.ts.

// Made-up homes at points on real streets. The street names are public map data; there are no
// house numbers and no people.
const HOMES: EnrichHome[] = [
  // A residential street in Barton Hills, far from any major road: should score quiet.
  { id: 'austin-quiet', lat: 30.25885, lon: -97.7763, address: 'Cliffside Dr' },
  // On South Lamar Boulevard, a primary road: should not score quiet.
  { id: 'austin-primary', lat: 30.24697, lon: -97.77728, address: 'S Lamar Blvd' },
  // A residential street about 100 m from South Lamar: not quiet because of the major road.
  { id: 'austin-near-major', lat: 30.24834, lon: -97.77362, address: 'Goodrich Ave' }
]

interface Way { type: string, id: number, tags?: Record<string, string>, geometry?: Array<{ lat: number, lon: number }> }
const fixture = JSON.parse(readFileSync('fixtures/osm/austin-roads.json', 'utf8')) as { elements: Way[] }
const roads: RoadRow[] = fixture.elements
  .filter(w => w.type === 'way' && w.tags?.highway && w.geometry)
  .map(w => ({ osmId: w.id, roadClass: w.tags!.highway!, name: w.tags!.name ?? w.tags!.ref ?? null, line: w.geometry! }))

describe('quiet street on real Austin roads', () => {
  it('scores a home on a residential street far from a highway as quiet, and one on a primary road as not', () => {
    expect(roads.length).toBeGreaterThan(0)
    const { db, close } = openPlaces({ roads })
    try {
      const result = measureQuietStreet(db, HOMES, OSM_SOURCE)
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
    } finally {
      close()
    }
  })
})
