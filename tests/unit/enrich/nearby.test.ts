import { describe, expect, it } from 'vitest'
import {
  ENRICHMENT_UNAVAILABLE,
  MAX_AREAS_PER_KIND,
  distanceToPlaceMiles,
  MAX_SEARCH_MILES,
  measureNearby,
  placesFromElements,
  placesQuery,
  planAreas,
  searchMilesFor
} from '../../../src/enrich/index.js'
import { overpassJson, testClient } from '../../helpers/overpassReplay.js'
import { at } from './synthetic.js'

const PARKS = [
  // A small park as a node, 800 m north of (30, -97).
  { type: 'node', id: 1, ...at(800), tags: { leisure: 'park', name: 'Pocket Park' } },
  // A large park as a way (its outline and bounding box) whose south edge is 3 km north.
  {
    type: 'way',
    id: 2,
    bounds: { minlat: at(3000).lat, minlon: -97.02, maxlat: at(6000).lat, maxlon: -96.98 },
    geometry: [
      { lat: at(3000).lat, lon: -97.02 },
      { lat: at(3000).lat, lon: -96.98 },
      { lat: at(6000).lat, lon: -96.98 },
      { lat: at(6000).lat, lon: -97.02 },
      { lat: at(3000).lat, lon: -97.02 }
    ],
    tags: { leisure: 'park', name: 'Big Park' }
  }
]

// Finding 2 of the second review on #5: a diagonal greenbelt from (30.20,-97.80) to (30.26,-97.74),
// about 100 m wide. Its bounding box covers a big square of town that is not park.
const GREENBELT = {
  type: 'way',
  id: 10,
  bounds: { minlat: 30.2, minlon: -97.801, maxlat: 30.261, maxlon: -97.74 },
  geometry: [
    { lat: 30.2, lon: -97.8 },
    { lat: 30.26, lon: -97.74 },
    { lat: 30.261, lon: -97.741 },
    { lat: 30.201, lon: -97.801 },
    { lat: 30.2, lon: -97.8 }
  ],
  tags: { leisure: 'park', name: 'Greenbelt' }
}

// A park mapped as a relation: the outer ring split over two ways, with a hole (a lake) in the middle.
const corner = (n: number, e: number) => at(n, e)
const RING_PARK = {
  type: 'relation',
  id: 20,
  bounds: { minlat: at(-1000).lat, minlon: at(0, -1000).lon, maxlat: at(1000).lat, maxlon: at(0, 1000).lon },
  members: [
    { type: 'way', ref: 21, role: 'outer', geometry: [corner(-1000, -1000), corner(-1000, 1000), corner(1000, 1000)] },
    { type: 'way', ref: 22, role: 'outer', geometry: [corner(1000, 1000), corner(1000, -1000), corner(-1000, -1000)] },
    { type: 'way', ref: 23, role: 'inner', geometry: [corner(-300, -300), corner(-300, 300), corner(300, 300), corner(300, -300), corner(-300, -300)] },
    { type: 'node', ref: 24, role: 'label', lat: at(0).lat, lon: at(0).lon }
  ],
  tags: { leisure: 'park', name: 'Ring Park' }
}

describe('distance to an area is to its outline, not its bounding box', () => {
  it('a home 2 miles from a diagonal greenbelt, inside its bounding box, is not "0 mi"', () => {
    const [park] = placesFromElements([GREENBELT] as never)
    const miles = distanceToPlaceMiles({ lat: 30.255, lon: -97.795 }, park!)
    expect(miles).toBeGreaterThan(1.5)
    expect(miles).toBeLessThan(2.5)
  })

  it('a home inside the greenbelt is 0 mi from it', () => {
    const [park] = placesFromElements([GREENBELT] as never)
    expect(distanceToPlaceMiles({ lat: 30.2305, lon: -97.7705 }, park!)).toBe(0)
  })

  it('measureNearby does not report the greenbelt as near a home inside its box but far from it', async () => {
    const client = testClient({ fetch: async () => new Response(overpassJson([GREENBELT])) })
    const result = await measureNearby(client, [{ id: 'h', lat: 30.255, lon: -97.795 }], 'park', 0.5)
    expect(result.homes.h).toEqual({ status: 'none_within', searchedMiles: 0.5, meets: false })
    expect(result.matching).toBe(0)
  })

  it('handles a multipolygon relation with a hole: in the hole is not in the park', () => {
    const [park] = placesFromElements([RING_PARK] as never)
    expect(distanceToPlaceMiles(at(600), park!)).toBe(0)
    const inHole = distanceToPlaceMiles(at(0), park!)
    expect(inHole).toBeGreaterThan(0.17)
    expect(inHole).toBeLessThan(0.2)
    expect(distanceToPlaceMiles(at(1500), park!)).toBeCloseTo(500 / 1609.344, 2)
  })

  it('treats an unclosed way as a line: no inside', () => {
    const line = { type: 'way', id: 30, geometry: [at(0, -1000), at(0, 1000), at(500, 1000)], tags: { name: 'Linear Park' } }
    const [park] = placesFromElements([line] as never)
    expect(distanceToPlaceMiles(at(200, 0), park!)).toBeCloseTo(200 / 1609.344, 2)
  })
})

describe('places', () => {
  it('reads nodes, outlines and centers', () => {
    const places = placesFromElements([
      ...PARKS,
      { type: 'relation', id: 3, center: { lat: 30.1, lon: -97.1 } },
      { type: 'way', id: 4 } // no position: dropped
    ] as never)
    expect(places.map(p => p.name)).toEqual(['Pocket Park', 'Big Park', null])
    expect(places[1]!.outline).toHaveLength(1)
  })

  it('builds one query per kind, nodes with positions and areas with their outlines', () => {
    const q = placesQuery('transit_stop', { south: 30, west: -98, north: 31, east: -97 })
    expect(q).toContain('node["highway"="bus_stop"](30.000000,-98.000000,31.000000,-97.000000);')
    expect(q).toContain('relation["railway"~"^(station|halt|tram_stop)$"]')
    expect(q).toMatch(/^\[out:json\]\[timeout:25\];\(node.*\);out;\(way.*\);out geom;$/)
  })

  it('clamps the distance searched', () => {
    expect(searchMilesFor(0.1)).toBe(0.25)
    expect(searchMilesFor(2)).toBe(2)
    expect(searchMilesFor(50)).toBe(MAX_SEARCH_MILES)
  })
})

describe('planAreas', () => {
  it('uses one box for homes close together', () => {
    const { areas, leftOver } = planAreas([{ id: 'a', ...at(0) }, { id: 'b', ...at(3000, 3000) }], 1)
    expect(areas).toHaveLength(1)
    expect(leftOver).toEqual([])
  })

  it('splits homes far apart into cells, up to a limit', () => {
    const homes = Array.from({ length: MAX_AREAS_PER_KIND + 2 }, (_, i) => ({ id: `h${i}`, lat: 30, lon: -100 + i }))
    const { areas, leftOver } = planAreas(homes, 1)
    expect(areas).toHaveLength(MAX_AREAS_PER_KIND)
    expect(leftOver).toHaveLength(2)
  })
})

describe('measureNearby', () => {
  it('reports the nearest place and whether it is within the distance asked', async () => {
    const client = testClient({ fetch: async () => new Response(overpassJson(PARKS)) })
    const homes = [
      { id: 'near', ...at(0) }, // Pocket Park at 0.5 mi
      { id: 'inside', ...at(4000) }, // inside Big Park
      { id: 'far', ...at(-4000) } // 2.98 mi from Pocket Park: past the 1 mile searched
    ]
    const result = await measureNearby(client, homes, 'park', 1)
    expect(result).toMatchObject({ criterion: 'near', kind: 'park', label: 'park', status: 'measured', matching: 2, queries: 1 })
    expect(result.homes.near).toEqual({ status: 'measured', miles: 0.5, name: 'Pocket Park', meets: true })
    expect(result.homes.inside).toEqual({ status: 'measured', miles: 0, name: 'Big Park', meets: true })
    expect(result.homes.far).toEqual({ status: 'none_within', searchedMiles: 1, meets: false })
  })

  it('reports a place found but farther than asked as not meeting it', async () => {
    const client = testClient({ fetch: async () => new Response(overpassJson(PARKS)) })
    const result = await measureNearby(client, [{ id: 'near', ...at(0) }], 'park', 0.25)
    expect(result.homes.near).toEqual({ status: 'none_within', searchedMiles: 0.25, meets: false })
    const wider = await measureNearby(client, [{ id: 'near', ...at(0) }], 'park', 0.4)
    expect(wider.homes.near).toEqual({ status: 'none_within', searchedMiles: 0.4, meets: false })
  })

  it('serves a repeated search from the cache', async () => {
    let calls = 0
    const client = testClient({ fetch: async () => (calls++, new Response(overpassJson(PARKS))) })
    await measureNearby(client, [{ id: 'a', ...at(0) }], 'park', 1)
    const again = await measureNearby(client, [{ id: 'a', ...at(0) }], 'park', 1)
    expect(calls).toBe(1)
    expect(again.fromCache).toBe(true)
  })

  it('marks the criterion unverified, enrichment unavailable, when Overpass fails', async () => {
    const client = testClient({ fetch: async () => new Response('slow down', { status: 429 }) })
    const result = await measureNearby(client, [{ id: 'a', ...at(0) }, { id: 'b', ...at(10) }], 'grocery', 1)
    expect(result).toMatchObject({ status: 'unverified', reason: ENRICHMENT_UNAVAILABLE, matching: 0, fromCache: false })
    expect(result.homes.a).toEqual({ status: 'unavailable', reason: ENRICHMENT_UNAVAILABLE })
  })
})
