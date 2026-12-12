import { describe, expect, it } from 'vitest'
import {
  Gazetteer,
  haversineMiles,
  MAX_SEARCH_RADIUS_MILES,
  MAX_TOWNS,
  nearestNamedTown,
  normalizeName,
  planSearchForTowns,
  planTownSearches,
  stateCode,
  townRadiusMiles,
  type Place
} from '../../src/places/index.js'

const MERCER_TOWNS = [
  { name: 'Hamilton', state: 'NJ', county: 'Mercer' },
  { name: 'Lawrence', state: 'NJ', county: 'Mercer' },
  'Ewing, NJ'
]

function fakePlace(name: string, lat: number, lon: number, landSqMi = 10): Place {
  return {
    id: `ZZ|${name}`,
    name,
    state: 'VT',
    counties: ['Test County'],
    type: 'town',
    lat,
    lon,
    landSqMi,
    kind: 'cousub',
    aliases: []
  }
}

describe('planSearchForTowns with the bundled data', () => {
  it('covers Hamilton, Lawrence and Ewing, New Jersey with a single radius search', () => {
    const result = planSearchForTowns(MERCER_TOWNS)
    expect(result.status).toBe('planned')
    if (result.status !== 'planned') return
    const { plan } = result
    expect(plan.strategy).toBe('single_radius')
    expect(plan.searches).toHaveLength(1)
    const [search] = plan.searches
    if (!search) return
    expect(search.towns.map(t => t.place.name)).toEqual(['Hamilton', 'Lawrence', 'Ewing'])
    expect(search.radiusMiles).toBeLessThanOrEqual(25)
    // The circle reaches every town's own radius.
    for (const town of search.towns) {
      expect(haversineMiles(search.center, town.center) + town.radiusMiles).toBeLessThanOrEqual(search.radiusMiles + 1e-9)
    }
    expect(plan.skipped).toEqual([])
  })

  it('plans two searches for two towns about 300 miles apart', () => {
    const result = planSearchForTowns(['Ewing, NJ', 'Portland, ME'])
    expect(result.status).toBe('planned')
    if (result.status !== 'planned') return
    const [a, b] = result.plan.searches
    expect(a && b && haversineMiles(a.center, b.center)).toBeGreaterThan(250)
    expect(result.plan.strategy).toBe('per_area')
    expect(result.plan.searches).toHaveLength(2)
    expect(result.plan.notes.join(' ')).toMatch(/too far apart/)
  })

  it('plans nothing while a town is ambiguous, and says which', () => {
    const result = planSearchForTowns(['Hamilton, NJ', 'Ewing, NJ'])
    expect(result.status).toBe('needs_clarification')
    if (result.status !== 'needs_clarification') return
    expect(result.unresolved).toHaveLength(1)
    expect(result.unresolved[0]?.status).toBe('ambiguous')
    expect(result.resolved.map(r => r.place.name)).toEqual(['Ewing'])
  })

  it('uses the injected gazetteer', () => {
    const gaz = new Gazetteer([fakePlace('Alpha', 44, -72)])
    const result = planSearchForTowns(['Alpha, VT'], { gazetteer: gaz })
    expect(result.status).toBe('planned')
  })
})

describe('planTownSearches', () => {
  it('groups near towns and keeps far ones apart', () => {
    const a = fakePlace('A', 44.0, -72.0)
    const b = fakePlace('B', 44.1, -72.1) // about 9 miles from A
    const c = fakePlace('C', 40.0, -75.0) // about 300 miles away
    const plan = planTownSearches([a, c, b])
    expect(plan.searches.map(s => s.towns.map(t => t.place.name))).toEqual([['A', 'B'], ['C']])
  })

  it('never plans more than three searches and reports the towns left out', () => {
    const far = [0, 1, 2, 3, 4].map(i => fakePlace(`T${i}`, 30 + i * 3, -100))
    const plan = planTownSearches(far)
    expect(plan.searches).toHaveLength(3)
    expect(plan.skipped.map(t => t.place.name)).toEqual(['T3', 'T4'])
    expect(plan.notes.join(' ')).toMatch(/left out/)
  })

  it('respects custom limits', () => {
    const a = fakePlace('A', 44.0, -72.0)
    const b = fakePlace('B', 44.1, -72.1)
    expect(planTownSearches([a, b], { maxSearchRadiusMiles: 3 }).searches).toHaveLength(2)
    expect(planTownSearches([a, b], { maxSearchRadiusMiles: 3, maxSearches: 1 }).skipped).toHaveLength(1)
  })

  it('treats the same town named twice as one', () => {
    const a = fakePlace('A', 44.0, -72.0)
    const plan = planTownSearches([a, a])
    expect(plan.searches).toHaveLength(1)
    expect(plan.searches[0]?.towns).toHaveLength(1)
  })

  it('throws on no towns', () => {
    expect(() => planTownSearches([])).toThrow()
    expect(() => planSearchForTowns([])).toThrow()
  })
})

describe('townRadiusMiles and nearestNamedTown', () => {
  it('scales with land area within 2 to 15 miles', () => {
    expect(townRadiusMiles({ landSqMi: 0.1 })).toBe(2)
    expect(townRadiusMiles({ landSqMi: 40 })).toBeCloseTo(4.6, 1)
    expect(townRadiusMiles({ landSqMi: 5000 })).toBe(15)
  })

  it('keeps homes near a named town and drops the rest', () => {
    const result = planSearchForTowns(MERCER_TOWNS)
    if (result.status !== 'planned') throw new Error('expected a plan')
    const towns = result.plan.searches.flatMap(s => s.towns)
    const ewing = towns.find(t => t.place.name === 'Ewing')
    if (!ewing) throw new Error('no Ewing')
    const home = { lat: ewing.center.lat + 0.01, lon: ewing.center.lon }
    expect(nearestNamedTown(home, towns)?.town.place.name).toBe('Ewing')
    // Philadelphia is about 30 miles away: in no named town.
    expect(nearestNamedTown({ lat: 39.95, lon: -75.16 }, towns)).toBeUndefined()
  })
})

describe('helpers', () => {
  it('normalizes names', () => {
    expect(normalizeName('St. Mary’s')).toBe('saint marys')
    expect(normalizeName('Cañon City')).toBe('canon city')
    expect(normalizeName('  Mt  Pleasant ')).toBe('mount pleasant')
  })

  it('maps state names and codes', () => {
    expect(stateCode('nj')).toBe('NJ')
    expect(stateCode('New  Jersey')).toBe('NJ')
    expect(stateCode('Washington DC')).toBe('DC')
    expect(stateCode('Narnia')).toBeUndefined()
  })

  it('measures distance', () => {
    // Seattle to Portland, Oregon: about 145 miles in a straight line.
    expect(haversineMiles({ lat: 47.62, lon: -122.35 }, { lat: 45.54, lon: -122.65 })).toBeCloseTo(144, -1)
  })
})

// Review of PR #2, finding 3: the request cap and the radius limit must not be widened by callers.
describe('planTownSearches limits', () => {
  const far = [0, 1, 2, 3, 4].map(i => fakePlace(`T${i}`, 30 + i * 3, -100))

  it.each([
    [-1, 1],
    [0, 1],
    [2.7, 2],
    [10, 3],
    [Number.NaN, 3],
    [Number.POSITIVE_INFINITY, 3]
  ])('maxSearches %s plans %s searches', (maxSearches, expected) => {
    const plan = planTownSearches(far, { maxSearches })
    expect(plan.searches).toHaveLength(expected)
    expect(plan.skipped).toHaveLength(5 - expected)
  })

  it('never plans a search wider than 100 miles', () => {
    // Boston and Pittsburgh: one circle covering both would be about 250 miles wide.
    const boston = fakePlace('Boston', 42.36, -71.06, 48)
    const pittsburgh = fakePlace('Pittsburgh', 40.44, -79.98, 55)
    for (const maxSearchRadiusMiles of [1000, Number.POSITIVE_INFINITY, Number.NaN, -5, 0]) {
      const plan = planTownSearches([boston, pittsburgh], { maxSearchRadiusMiles })
      expect(plan.searches).toHaveLength(2)
      for (const s of plan.searches) expect(s.radiusMiles).toBeLessThanOrEqual(MAX_SEARCH_RADIUS_MILES)
    }
  })

  it('passes the clamped limits through planSearchForTowns', () => {
    const result = planSearchForTowns(['Boston, MA', 'Pittsburgh, PA'], { maxSearchRadiusMiles: 1000, maxSearches: -1 })
    if (result.status !== 'planned') throw new Error('expected a plan')
    expect(result.plan.searches).toHaveLength(1)
    expect(result.plan.searches[0]?.radiusMiles).toBeLessThanOrEqual(MAX_SEARCH_RADIUS_MILES)
    expect(result.plan.skipped).toHaveLength(1)
  })
})

// Finding 4: the grouping is roughly cubic in the number of towns, so the list is capped.
describe('town count limit', () => {
  it(`rejects more than ${MAX_TOWNS} towns`, () => {
    const many = Array.from({ length: MAX_TOWNS + 1 }, (_, i) => fakePlace(`M${i}`, 40 + i * 0.01, -72))
    expect(() => planTownSearches(many)).toThrow(RangeError)
    expect(planTownSearches(many.slice(0, MAX_TOWNS)).searches.length).toBeGreaterThan(0)
    const names = Array.from({ length: MAX_TOWNS + 1 }, () => 'Ewing, NJ')
    expect(() => planSearchForTowns(names)).toThrow(RangeError)
  })
})
