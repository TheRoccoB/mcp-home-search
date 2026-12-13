import { describe, expect, it } from 'vitest'
import {
  ENRICHMENT_UNAVAILABLE,
  MAX_SEARCH_MILES,
  OSM_SOURCE,
  measureNearby,
  nearestStoredPlace,
  searchMilesFor,
  type PlaceRow
} from '../../../src/enrich/index.js'
import { MAX_NEAR_MILES } from '../../../src/core/schema.js'
import { at, openPlaces } from './synthetic.js'

const ring = (corners: Array<[number, number]>) => corners.map(([n, e]) => at(n, e))

const PARKS: PlaceRow[] = [
  // A small park mapped as a point, 800 m north of (30, -97).
  { kind: 'park', name: 'Pocket Park', source: 'osm', point: at(800) },
  // A large park mapped as an area whose south edge is 3 km north.
  {
    kind: 'park',
    name: 'Big Park',
    source: 'osm',
    area: true,
    parts: [ring([[3000, -2000], [3000, 2000], [6000, 2000], [6000, -2000], [3000, -2000]])]
  }
]

// A diagonal greenbelt from (30.20,-97.80) to (30.26,-97.74), about 100 m wide. Its bounding box
// covers a big square of town that is not park.
const GREENBELT: PlaceRow = {
  kind: 'park',
  name: 'Greenbelt',
  source: 'osm',
  area: true,
  parts: [[
    { lat: 30.2, lon: -97.8 },
    { lat: 30.26, lon: -97.74 },
    { lat: 30.261, lon: -97.741 },
    { lat: 30.201, lon: -97.801 },
    { lat: 30.2, lon: -97.8 }
  ]]
}

// A park mapped as a relation with a hole (a lake) in the middle.
const RING_PARK: PlaceRow = {
  kind: 'park',
  name: 'Ring Park',
  source: 'osm',
  area: true,
  parts: [
    ring([[-1000, -1000], [-1000, 1000], [1000, 1000], [1000, -1000], [-1000, -1000]]),
    ring([[-300, -300], [-300, 300], [300, 300], [300, -300], [-300, -300]])
  ]
}

describe('distances come from the stored geometry, not the bounding box', () => {
  it('a home 2 miles from a diagonal greenbelt, inside its bounding box, is not near it', () => {
    const { db, close } = openPlaces({ places: [GREENBELT], coverage: [{ lat: 30.255, lon: -97.795 }] })
    try {
      const nearest = nearestStoredPlace(db, { lat: 30.255, lon: -97.795 }, 'park', 5)
      expect(nearest!.miles).toBeGreaterThan(1.5)
      expect(nearest!.miles).toBeLessThan(2.5)
      const r = measureNearby(db, [{ id: 'h', lat: 30.255, lon: -97.795 }], 'park', 0.5, OSM_SOURCE)
      expect(r.homes.h).toEqual({ status: 'none_within', searchedMiles: 0.5, meets: false })
      expect(nearestStoredPlace(db, { lat: 30.2305, lon: -97.7705 }, 'park', 1)!.miles).toBe(0)
    } finally {
      close()
    }
  })

  it('handles an area with a hole: in the hole is not in the park', () => {
    const { db, close } = openPlaces({ places: [RING_PARK] })
    try {
      expect(nearestStoredPlace(db, at(600), 'park', 1)!.miles).toBe(0)
      const inHole = nearestStoredPlace(db, at(0), 'park', 1)!.miles
      expect(inHole).toBeGreaterThan(0.17)
      expect(inHole).toBeLessThan(0.2)
      expect(nearestStoredPlace(db, at(1500), 'park', 1)!.miles).toBeCloseTo(500 / 1609.344, 2)
    } finally {
      close()
    }
  })

  it('treats a line (an unclosed way) as a line: no inside', () => {
    const { db, close } = openPlaces({ places: [{ kind: 'park', name: 'Linear Park', source: 'osm', parts: [[at(0, -1000), at(0, 1000), at(500, 1000)]] }] })
    try {
      expect(nearestStoredPlace(db, at(200, 0), 'park', 1)!.miles).toBeCloseTo(200 / 1609.344, 2)
    } finally {
      close()
    }
  })
})

describe('measureNearby (from the places file)', () => {
  it('reports the nearest place and whether it is within the distance asked', () => {
    const { db, close } = openPlaces({ places: PARKS, coverage: [at(0), at(4000), at(-4000)] })
    try {
      const homes = [
        { id: 'near', ...at(0) }, // Pocket Park at 0.5 mi
        { id: 'inside', ...at(4000) }, // inside Big Park
        { id: 'far', ...at(-4000) } // 2.98 mi from Pocket Park: past the 1 mile searched
      ]
      const result = measureNearby(db, homes, 'park', 1, OSM_SOURCE)
      expect(result).toMatchObject({ criterion: 'near', kind: 'park', label: 'park', status: 'measured', matching: 2 })
      expect(result.homes.near).toEqual({ status: 'measured', miles: 0.5, name: 'Pocket Park', meets: true })
      expect(result.homes.inside).toEqual({ status: 'measured', miles: 0, name: 'Big Park', meets: true })
      expect(result.homes.far).toEqual({ status: 'none_within', searchedMiles: 1, meets: false })
    } finally {
      close()
    }
  })

  it('picks the nearest of several, across sources, whatever order they were stored in', () => {
    const { db, close } = openPlaces({
      places: [
        { kind: 'school', name: 'Far School', source: 'nces_public', point: at(1500) },
        { kind: 'school', name: 'Near School', source: 'nces_private', point: at(0, 300) },
        { kind: 'school', name: 'Mid School', source: 'osm', point: at(-700) }
      ]
    })
    try {
      const r = measureNearby(db, [{ id: 'h', ...at(0) }], 'school', 1, OSM_SOURCE)
      expect(r.homes.h).toMatchObject({ status: 'measured', name: 'Near School', meets: true, miles: 0.19 })
    } finally {
      close()
    }
  })

  it('keeps kinds apart: a park is not a school, and a place can be stored as two kinds', () => {
    const { db, close } = openPlaces({
      places: [
        { kind: 'park', name: 'Only Park', source: 'osm', point: at(100) },
        { kind: 'transit_stop', name: 'Main St Station', source: 'osm', point: at(200) },
        { kind: 'grocery', name: 'Corner Market', source: 'osm', point: at(300) }
      ]
    })
    try {
      const home = [{ id: 'h', ...at(0) }]
      expect(measureNearby(db, home, 'school', 2, OSM_SOURCE).homes.h).toEqual({ status: 'none_within', searchedMiles: 2, meets: false })
      expect(measureNearby(db, home, 'transit_stop', 1, OSM_SOURCE).homes.h).toMatchObject({ name: 'Main St Station' })
      expect(measureNearby(db, home, 'grocery', 1, OSM_SOURCE).homes.h).toMatchObject({ name: 'Corner Market' })
    } finally {
      close()
    }
  })

  it('reports a place found but farther than asked as not meeting it', () => {
    const { db, close } = openPlaces({ places: PARKS })
    try {
      expect(measureNearby(db, [{ id: 'h', ...at(0) }], 'park', 0.25, OSM_SOURCE).homes.h).toEqual({ status: 'none_within', searchedMiles: 0.25, meets: false })
      expect(measureNearby(db, [{ id: 'h', ...at(0) }], 'park', 0.4, OSM_SOURCE).homes.h).toEqual({ status: 'none_within', searchedMiles: 0.4, meets: false })
      // Searching farther finds the place, though it is farther than the 0.25 asked.
      expect(nearestStoredPlace(db, at(0), 'park', 5)!.place.name).toBe('Pocket Park')
    } finally {
      close()
    }
  })

  it('finds the nearest of many dense places (bus stops) by growing the circle', () => {
    const stops: PlaceRow[] = []
    for (let i = 0; i < 2000; i++) stops.push({ kind: 'transit_stop', name: `Stop ${i}`, source: 'osm', point: at(200 + (i % 50) * 120, Math.floor(i / 50) * 120 - 2400) })
    const { db, close } = openPlaces({ places: stops })
    try {
      const r = measureNearby(db, [{ id: 'h', ...at(0) }], 'transit_stop', 5, OSM_SOURCE)
      expect(r.homes.h).toMatchObject({ status: 'measured', name: 'Stop 1000', miles: 0.12 })
    } finally {
      close()
    }
  })

  it('leaves homes outside the data\'s coverage, or without coordinates, unverified', () => {
    const { db, close } = openPlaces({ places: PARKS })
    try {
      const r = measureNearby(db, [{ id: 'far', lat: 45, lon: -120 }, { id: 'bad', lat: Number.NaN, lon: 0 }], 'park', 1, OSM_SOURCE)
      expect(r).toMatchObject({ status: 'unverified', reason: ENRICHMENT_UNAVAILABLE, detail: 'map data covers the test area only', matching: 0 })
      expect(r.homes.bad).toEqual({ status: 'unavailable', reason: 'the listing has no coordinates' })
    } finally {
      close()
    }
  })

  it('stops when the caller gives up: homes not reached are unverified', () => {
    const { db, close } = openPlaces({ places: PARKS })
    try {
      const gaveUp = new AbortController()
      gaveUp.abort()
      const r = measureNearby(db, [{ id: 'h', ...at(0) }], 'park', 1, OSM_SOURCE, { signal: gaveUp.signal })
      expect(r.status).toBe('unverified')
      expect(r.detail).toMatch(/took too long/)
    } finally {
      close()
    }
  })

  it('measures distances past 5 miles: a hospital 7 mi away meets "within 10 mi"', () => {
    const hospital: PlaceRow = { kind: 'hospital', name: 'County Hospital', source: 'osm', point: at(7 * 1609.344) }
    const { db, close } = openPlaces({ places: [hospital] })
    try {
      const r = measureNearby(db, [{ id: 'h', ...at(0) }], 'hospital', 10, OSM_SOURCE)
      expect(r.searchedMiles).toBe(10)
      expect(r.homes.h).toMatchObject({ status: 'measured', name: 'County Hospital', meets: true })
      expect(measureNearby(db, [{ id: 'h', ...at(0) }], 'hospital', 25, OSM_SOURCE).homes.h).toMatchObject({ status: 'measured', meets: true })
      expect(measureNearby(db, [{ id: 'h', ...at(0) }], 'hospital', 5, OSM_SOURCE).homes.h).toEqual({ status: 'none_within', searchedMiles: 5, meets: false })
    } finally {
      close()
    }
  })

  it('clamps the distance searched, and searches as far as any search may ask', () => {
    expect(searchMilesFor(0.1)).toBe(0.25)
    expect(searchMilesFor(2)).toBe(2)
    expect(searchMilesFor(10)).toBe(10)
    expect(MAX_SEARCH_MILES).toBe(MAX_NEAR_MILES)
    expect(searchMilesFor(50)).toBe(MAX_SEARCH_MILES)
  })
})
