import type { EnrichHome } from '../src/enrich/index.js'

// Made-up homes at points on real Austin, Texas streets, used to record and replay Overpass
// answers. The street names are public map data; there are no house numbers and no people.
export const AUSTIN_FIXTURE_HOMES: EnrichHome[] = [
  // A residential street in Barton Hills, far from any major road: should score quiet.
  { id: 'austin-quiet', lat: 30.25885, lon: -97.7763, address: 'Cliffside Dr' },
  // On South Lamar Boulevard, a primary road: should not score quiet.
  { id: 'austin-primary', lat: 30.24697, lon: -97.77728, address: 'S Lamar Blvd' },
  // A residential street about 100 m from South Lamar: not quiet because of the major road.
  { id: 'austin-near-major', lat: 30.24834, lon: -97.77362, address: 'Goodrich Ave' }
]

/** The roads recording: written by scripts/record-overpass-fixtures.ts, read by the tests. */
export const AUSTIN_FIXTURE_FILE = 'fixtures/overpass/austin-roads.json'
