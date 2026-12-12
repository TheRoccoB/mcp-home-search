import { describe, expect, it } from 'vitest'
import {
  ENRICHMENT_UNAVAILABLE_REASON,
  FREE_TEXT_REASON,
  classifyCriteria,
  effectivePriceRange,
  enrichmentNeeds,
  inRange,
  isStretchPrice,
  milesBetween,
  normalizeCriteria,
  type SearchArea,
  type SearchHomesInput
} from '../../../src/core/index.js'
import { listing } from './fixtures.js'

const seattle: SearchHomesInput = {
  locations: [{ city: 'Seattle', state: 'WA' }],
  listing_type: 'sale',
  year_built: { min: 2000 },
  bedrooms: { min: 3 },
  price: { max: 1200000 },
  max_hoa: 400,
  near: [{ kind: 'park', max_miles: 0.25 }],
  quiet_street: true,
  other_criteria: ['pool'],
  nice_to_have: { other_criteria: ['garage'], square_feet: { min: 2000 } },
  mentioned_protected_characteristics: []
}

describe('classifyCriteria', () => {
  it('puts hard filters in the fixed funnel order whatever the input order', () => {
    const plan = classifyCriteria(normalizeCriteria(seattle), { enrichment: { homes: new Map() } })
    expect(plan.hard.map(h => h.id)).toEqual(['location', 'price', 'bedrooms', 'year_built', 'max_hoa'])
    expect(plan.hard.find(h => h.id === 'max_hoa')?.ranAt).toBe('local')
    expect(plan.hard.find(h => h.id === 'price')?.ranAt).toBe('rentcast')
  })

  it('scores near and quiet street, never filters on them', () => {
    const plan = classifyCriteria(normalizeCriteria(seattle), { enrichment: { homes: new Map() } })
    expect(plan.soft.map(s => s.id)).toEqual(['near:park', 'quiet_street', 'nice:square_feet'])
    expect(plan.soft.map(s => s.preference)).toEqual([false, false, true])
    expect(plan.unverified).toEqual([
      { id: 'other:1', label: 'pool', preference: false, reason: FREE_TEXT_REASON },
      { id: 'nice:other:1', label: 'garage', preference: true, reason: FREE_TEXT_REASON }
    ])
  })

  it('moves enrichment criteria to unverified when enrichment is missing or failed', () => {
    const none = classifyCriteria(normalizeCriteria(seattle))
    expect(none.soft.map(s => s.id)).toEqual(['nice:square_feet'])
    expect(none.unverified.find(u => u.id === 'near:park')?.reason).toBe(ENRICHMENT_UNAVAILABLE_REASON)

    const partial = classifyCriteria(normalizeCriteria(seattle), {
      enrichment: { homes: new Map(), failures: { quiet_street: 'road data timed out' } }
    })
    expect(partial.soft.map(s => s.id)).toEqual(['near:park', 'nice:square_feet'])
    expect(partial.unverified.find(u => u.id === 'quiet_street')?.reason).toBe('Could not be measured: road data timed out')
  })

  it('honours the remote filter set', () => {
    const plan = classifyCriteria(normalizeCriteria(seattle), { remoteCriteria: new Set(['location']) })
    expect(plan.hard.filter(h => h.ranAt === 'rentcast').map(h => h.id)).toEqual(['location'])
  })

  it('labels criteria in plain English', () => {
    const plan = classifyCriteria(normalizeCriteria({ ...seattle, price: { min: 300000, max: 400000 }, price_stretch_max: 450000 }))
    expect(plan.hard.map(h => h.label)).toEqual([
      'in Seattle, WA',
      'price $300,000 to $400,000 (stretch to $450,000)',
      '3+ bedrooms',
      'built 2000 or later',
      'HOA up to $400 a month'
    ])
  })

  it('checks location by areas, point radius, ZIP or city', () => {
    const inTown = listing({ city: 'Trenton', state: 'NJ', zipCode: '08619', latitude: 40.23, longitude: -74.69 })
    const far = listing({ city: 'Newark', state: 'NJ', zipCode: '07102', latitude: 40.73, longitude: -74.17 })
    const check = (input: Partial<SearchHomesInput>, areas?: SearchArea[]) => {
      const plan = classifyCriteria(normalizeCriteria({ ...seattle, ...input }), { areas })
      const loc = plan.hard[0]
      return [inTown, far].map(l => loc?.check(l))
    }
    expect(check({}, [{ latitude: 40.22, longitude: -74.7, radius_miles: 5, label: 'Hamilton, NJ' }])).toEqual([true, false])
    expect(check({ locations: [{ latitude: 40.22, longitude: -74.7, radius_miles: 5 }] })).toEqual([true, false])
    expect(check({ locations: [{ zip_code: '07102' }] })).toEqual([false, true])
    expect(check({ locations: [{ city: 'newark', state: 'nj' }] })).toEqual([false, true])
    expect(() => check({ locations: [{ city: 'Hamilton', state: 'NJ', radius_miles: 5 }] })).toThrow(/needs resolving/)
    expect(check({ locations: [{ city: 'Hamilton', state: 'NJ', radius_miles: 5 }] }, [{ latitude: 40.22, longitude: -74.7, radius_miles: 5 }])).toEqual([true, false])
    // A ZIP next to areas is matched by ZIP; a radius around a ZIP is not supported, so only the ZIP counts.
    expect(check({ locations: [{ city: 'Hamilton', state: 'NJ', radius_miles: 5 }, { zip_code: '07102' }] }, [{ latitude: 40.22, longitude: -74.7, radius_miles: 5 }]))
      .toEqual([true, true])
    expect(check({ locations: [{ zip_code: '07102', radius_miles: 3 }] })).toEqual([false, true])
    expect(classifyCriteria(normalizeCriteria(seattle), { areas: [{ latitude: 1, longitude: 2, radius_miles: 3, label: 'Hamilton, NJ' }] }).hard[0]?.label)
      .toBe('in Hamilton, NJ')
  })

  it('does not put "in" before a radius in the location label', () => {
    const label = (input: Partial<SearchHomesInput>, areas?: SearchArea[]) => classifyCriteria(normalizeCriteria({ ...seattle, ...input }), { areas }).hard[0]?.label
    expect(label({ locations: [{ latitude: 47.6, longitude: -122.3, radius_miles: 2 }] })).toBe('within 2 mi of 47.6000, -122.3000')
    expect(label({ locations: [{ zip_code: '98103', radius_miles: 2 }] })).toBe('in ZIP 98103')
    expect(label({}, [{ latitude: 47.6, longitude: -122.3, radius_miles: 2 }])).toBe('within 2 mi of 47.6000, -122.3000')
    expect(label({ locations: [{ city: 'Boise', state: 'ID', radius_miles: 10 }, { zip_code: '78704' }] }, [{ latitude: 43.6, longitude: -116.2, radius_miles: 10, label: 'within 10 mi of Boise, ID' }]))
      .toBe('within 10 mi of Boise, ID or in ZIP 78704')
    expect(label({ locations: [{ city: 'Austin', state: 'TX' }, { zip_code: '78704' }] })).toBe('in Austin, TX or ZIP 78704')
  })
})

describe('helpers', () => {
  it('reports the enrichment a search needs', () => {
    expect(enrichmentNeeds(normalizeCriteria({
      ...seattle,
      quiet_street: undefined,
      nice_to_have: { near: [{ kind: 'park', max_miles: 1 }, { kind: 'grocery', max_miles: 1 }], quiet_street: true }
    }))).toEqual({ placeKinds: ['park', 'grocery'], quietStreet: true })
  })

  it('uses the stretch ceiling for the source and labels stretch homes', () => {
    const c = normalizeCriteria({ ...seattle, price: { min: 200000, max: 400000 }, price_stretch_max: 500000 })
    expect(effectivePriceRange(c)).toEqual({ min: 200000, max: 500000 })
    expect(isStretchPrice(listing({ price: 400000 }), c)).toBe(false)
    expect(isStretchPrice(listing({ price: 450000 }), c)).toBe(true)
    expect(isStretchPrice(listing({ price: 500001 }), c)).toBe(false)
    expect(isStretchPrice(listing({ price: null }), c)).toBe(false)
  })

  it('treats missing values as unknown, not as a miss', () => {
    expect(inRange(null, { min: 1 })).toBeNull()
    expect(inRange(undefined, { min: 1 })).toBeNull()
    expect(inRange(1, { min: 1, max: 1 })).toBe(true)
    expect(inRange(0, { min: 1 })).toBe(false)
  })

  it('measures distance in miles', () => {
    // One degree of latitude is about 69 miles.
    expect(milesBetween(40, -75, 41, -75)).toBeCloseTo(69.1, 0)
    expect(milesBetween(40, -75, 40, -75)).toBe(0)
  })
})
