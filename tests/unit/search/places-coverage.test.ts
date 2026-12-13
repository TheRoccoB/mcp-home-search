// A places file built for California only (the scope of the first real build): a home elsewhere
// must come back "not verified: map data covers California only", never "nothing nearby" or a
// failed criterion. Coverage is decided from the file (its coverage table and meta), not the code.
import { describe, expect, it } from 'vitest'
import type { SearchHomesInput } from '../../../src/core/index.js'
import { OSM_SOURCE, measureNearby, measureQuietStreet } from '../../../src/enrich/index.js'
import { PlacesEnrichmentProvider, fixtureServices, searchHomes } from '../../../src/search/index.js'
import { openPlaces } from '../enrich/synthetic.js'

// Made-up places around Sacramento, California; the homes searched are the synthetic Austin, Texas fixtures.
const SACRAMENTO = { lat: 38.58, lon: -121.49 }
const near = (dLat: number, dLon = 0) => ({ lat: SACRAMENTO.lat + dLat, lon: SACRAMENTO.lon + dLon })

function californiaFile(withSchools: boolean) {
  return openPlaces({
    places: [
      { kind: 'park', name: 'Example Park', source: 'osm', point: near(0.002) },
      // A nationwide NCES school point in Texas, as the real build keeps schools for the whole US.
      ...(withSchools ? [{ kind: 'school' as const, name: 'Example Texas School', source: 'nces_public', point: { lat: 30.2807, lon: -97.6325 } }] : [])
    ],
    roads: [{ osmId: 1, roadClass: 'residential', name: 'Example Street', line: [near(0, -0.01), near(0, 0.01)] }],
    coverage: [],
    meta: { region: 'us/california', coverage: 'California', ...(withSchools ? { nces_public_year: '2024-25' } : {}) }
  })
}

describe('a California-only places file', () => {
  it('measures a home in California', () => {
    const { db, close } = californiaFile(false)
    try {
      expect(db.covers(near(0))).toBe(true)
      const r = measureNearby(db, [{ id: 'ca', ...near(0) }], 'park', 1, OSM_SOURCE)
      expect(r.homes.ca).toMatchObject({ status: 'measured', name: 'Example Park', meets: true })
    } finally {
      close()
    }
  })

  it('leaves a home outside California unverified, saying the data covers California only', () => {
    const { db, close } = californiaFile(false)
    try {
      const austin = { id: 'tx', lat: 30.2672, lon: -97.7431, address: '1 Example St' }
      expect(db.covers(austin)).toBe(false)
      const park = measureNearby(db, [austin], 'park', 1, OSM_SOURCE)
      expect(park).toMatchObject({ status: 'unverified', detail: 'map data covers California only', matching: 0 })
      expect(park.homes.tx).toEqual({ status: 'unavailable', reason: 'map data covers California only' })
      const quiet = measureQuietStreet(db, [austin], OSM_SOURCE)
      expect(quiet.homes.tx).toEqual({ status: 'unavailable', reason: 'map data covers California only' })
    } finally {
      close()
    }
  })

  it('reports it as not verified in search_homes, not as "no park nearby"', async () => {
    const { db, close } = californiaFile(false)
    try {
      const services = { ...fixtureServices(), enrichment: new PlacesEnrichmentProvider(db) }
      const input: SearchHomesInput = {
        locations: [{ city: 'Austin', state: 'TX' }],
        listing_type: 'sale',
        near: [{ kind: 'park', max_miles: 1 }],
        quiet_street: true,
        mentioned_protected_characteristics: []
      }
      const out = (await searchHomes(services, input)).structuredContent
      expect(out.status).toBe('ok')
      expect(out.homes?.length).toBeGreaterThan(0)
      expect(out.criteria_report?.unverified.map(u => [u.id, u.reason])).toEqual([
        ['near:park', 'Could not be measured: map data covers California only'],
        ['quiet_street', 'Could not be measured: map data covers California only']
      ])
      expect(out.criteria_report?.scored.some(c => c.id === 'near:park')).toBe(false)
    } finally {
      close()
    }
  })

  it('still answers schools nationwide when the NCES lists are in the file', () => {
    const { db, close } = californiaFile(true)
    try {
      const austin = { id: 'tx', lat: 30.2807, lon: -97.6330 }
      expect(measureNearby(db, [austin], 'school', 1, OSM_SOURCE).homes.tx).toMatchObject({ status: 'measured', name: 'Example Texas School' })
      expect(measureNearby(db, [austin], 'park', 1, OSM_SOURCE).homes.tx).toEqual({ status: 'unavailable', reason: 'map data covers California only' })
    } finally {
      close()
    }
  })
})
