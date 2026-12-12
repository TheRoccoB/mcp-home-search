import { describe, expect, it } from 'vitest'
import {
  ENRICHMENT_UNAVAILABLE,
  MAX_AREAS_PER_KIND,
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
  // A large park as a way with a bounding box whose south edge is 3 km north.
  {
    type: 'way',
    id: 2,
    bounds: { minlat: at(3000).lat, minlon: -97.02, maxlat: at(6000).lat, maxlon: -96.98 },
    tags: { leisure: 'park', name: 'Big Park' }
  }
]

describe('places', () => {
  it('reads nodes, bounding boxes and centers', () => {
    const places = placesFromElements([
      ...PARKS,
      { type: 'relation', id: 3, center: { lat: 30.1, lon: -97.1 } },
      { type: 'way', id: 4 } // no position: dropped
    ] as never)
    expect(places.map(p => p.name)).toEqual(['Pocket Park', 'Big Park', null])
    expect(places[1]!.box).toBeDefined()
  })

  it('builds one query per kind, nodes with positions and areas with boxes', () => {
    const q = placesQuery('transit_stop', { south: 30, west: -98, north: 31, east: -97 })
    expect(q).toContain('node["highway"="bus_stop"](30.000000,-98.000000,31.000000,-97.000000);')
    expect(q).toContain('relation["railway"~"^(station|halt|tram_stop)$"]')
    expect(q).toMatch(/^\[out:json\]\[timeout:25\];\(node.*\);out;\(way.*\);out tags bb;$/)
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
