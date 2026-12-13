import { describe, expect, it } from 'vitest'
import {
  CAPPED_NOTICE,
  CAP_REACHED_NOTHING_SAVED_SENTENCE,
  EMPTY_RESULT_NOTICE,
  NOT_MEASURED_REASON,
  NO_LISTINGS_NOTICE,
  SearchDeclinedError,
  SearchHomesOutputSchema,
  UnresolvedLocationError,
  rankHomes,
  runSearch,
  scoreHomes,
  type HomeEnrichment,
  type SearchHomesInput
} from '../../../src/core/index.js'
import { busyEnrichment, listing, seattleListings } from './fixtures.js'

// Five criteria, as in the Seattle comparison: price, bedrooms, built after 2000,
// near a park and a quiet street, plus a pool the data cannot check.
const seattleFive: SearchHomesInput = {
  locations: [{ city: 'Seattle', state: 'WA' }],
  listing_type: 'sale',
  price: { max: 1200000 },
  bedrooms: { min: 3 },
  year_built: { min: 2000 },
  near: [{ kind: 'park', max_miles: 0.25 }],
  quiet_street: true,
  other_criteria: ['pool'],
  mentioned_protected_characteristics: []
}

describe('runSearch: Seattle, five criteria', () => {
  const listings = seattleListings()

  it('is never empty because of a soft criterion', () => {
    const { output } = runSearch({ criteria: seattleFive, listings, enrichment: busyEnrichment(listings) })
    expect(SearchHomesOutputSchema.parse(output)).toEqual(output)
    expect(output.total_found).toBe(5)
    expect(output.homes.map(h => h.id).sort()).toEqual(['sea-01', 'sea-02', 'sea-05', 'sea-08', 'sea-12'])
    // No home is near a park or on a quiet street, and none was removed for it.
    expect(output.funnel.soft).toEqual([
      { id: 'near:park', label: 'within 0.25 mi of a park', preference: false, met: 0, not_met: 5, unknown: 0 },
      { id: 'quiet_street', label: 'quiet street', preference: false, met: 0, not_met: 5, unknown: 0 }
    ])
    expect(output.homes.every(h => h.score === 0 && h.missed.includes('near:park') && h.missed.includes('quiet_street'))).toBe(true)
    expect(output.notices).toEqual([])
  })

  it('records the count after each hard filter, in order', () => {
    const { output } = runSearch({ criteria: seattleFive, listings, enrichment: busyEnrichment(listings) })
    expect(output.funnel.fetched).toBe(12)
    expect(output.funnel.hard.map(s => [s.id, s.remaining, s.removed])).toEqual([
      ['location', 12, 0],
      ['price', 10, 2],
      ['bedrooms', 8, 2],
      ['year_built', 5, 3]
    ])
  })

  it('reports applied, scored and unverified criteria', () => {
    const { output } = runSearch({ criteria: seattleFive, listings, enrichment: busyEnrichment(listings) })
    const report = output.criteria_report
    expect(report.applied.map(a => a.id)).toEqual(['location', 'price', 'bedrooms', 'year_built'])
    expect(report.scored.map(s => s.id)).toEqual(['near:park', 'quiet_street'])
    expect(report.scored[0]?.measured.map(m => m.home_id)).toEqual(output.homes.map(h => h.id))
    expect(report.scored[0]?.measured.every(m => typeof m.value === 'number' && m.met === false)).toBe(true)
    expect(report.unverified).toEqual([expect.objectContaining({ id: 'other:1', label: 'pool', preference: false })])
    expect(output.applied_filters.lines).toEqual([
      'Listing type: for sale',
      'Filter (by the listings source): in Seattle, WA',
      'Filter (by the listings source): price up to $1,200,000',
      'Filter (by this server): 3+ bedrooms',
      'Filter (by this server): built 2000 or later',
      'Scored, not filtered: within 0.25 mi of a park',
      'Scored, not filtered: quiet street',
      'Not verified: pool',
      'Sort: best match; up to 10 homes'
    ])
    expect(output.applied_filters.instruction).toMatch(/call search_homes again with the full set/)
  })

  it('ranks homes that meet scored criteria first and explains why', () => {
    const enrichment = busyEnrichment(listings)
    const homes = new Map(enrichment.homes)
    homes.set('sea-12', { nearest: { park: { miles: 0.2 } }, quietStreet: { quiet: true, roadClass: 'residential', milesToMajorRoad: 0.4 } })
    homes.set('sea-08', { nearest: { park: { miles: 0.1 } }, quietStreet: { quiet: false, roadClass: 'primary', milesToMajorRoad: 0 } })
    const { output } = runSearch({ criteria: seattleFive, listings, enrichment: { homes } })
    expect(output.homes.slice(0, 2).map(h => [h.id, h.score])).toEqual([['sea-12', 1], ['sea-08', 0.5]])
    const top = output.homes[0]
    expect(top?.distances).toEqual([{ kind: 'park', miles: 0.2, max_miles: 0.25, met: true }])
    expect(top?.quiet_street).toEqual({ quiet: true, road_class: 'residential', miles_to_major_road: 0.4 })
    expect(top?.why).toBe('$880,000, 3 bd, 2 ba, 1,800 sq ft, built 2003. Meets: park 0.2 mi, quiet street.')
    expect(output.homes[1]?.why).toContain('Misses: quiet street.')
    expect(output.funnel.soft.map(s => s.met)).toEqual([2, 1])
  })

  it('still returns homes when enrichment is unavailable, and says so', () => {
    const { output } = runSearch({ criteria: seattleFive, listings })
    expect(output.total_found).toBe(5)
    expect(output.criteria_report.scored).toEqual([])
    expect(output.criteria_report.unverified.map(u => u.id)).toEqual(['near:park', 'quiet_street', 'other:1'])
    expect(output.homes[0]?.distances).toEqual([{ kind: 'park', miles: null, max_miles: 0.25, met: null }])
    expect(output.homes.every(h => h.score === 1)).toBe(true)
  })

  it('carries nothing from one search into the next', () => {
    const first = runSearch({ criteria: seattleFive, listings, enrichment: busyEnrichment(listings) })
    const austin = [listing({ id: 'aus-1', city: 'Austin', state: 'TX', price: 450000, bedrooms: 3 })]
    const second = runSearch({
      criteria: { locations: [{ city: 'Austin', state: 'TX' }], listing_type: 'sale', mentioned_protected_characteristics: [] },
      listings: austin
    })
    expect(second.output.applied_filters.lines).toEqual(['Listing type: for sale', 'Filter (by the listings source): in Austin, TX', 'Sort: best match; up to 10 homes'])
    expect(second.output.criteria_report.scored).toEqual([])
    expect(second.output.criteria_report.unverified).toEqual([])
    expect(second.output.homes.map(h => h.id)).toEqual(['aus-1'])
    // Same input, same output.
    expect(runSearch({ criteria: seattleFive, listings, enrichment: busyEnrichment(listings) }).output).toEqual(first.output)
  })
})

describe('runSearch: stretch price', () => {
  const criteria: SearchHomesInput = {
    locations: [{ city: 'Seattle', state: 'WA' }],
    listing_type: 'sale',
    price: { min: 200000, max: 400000 },
    price_stretch_max: 500000,
    mentioned_protected_characteristics: []
  }
  const listings = [
    listing({ id: 'in-budget', price: 380000 }),
    listing({ id: 'stretch', price: 460000 }),
    listing({ id: 'too-much', price: 520000 }),
    listing({ id: 'too-cheap', price: 150000 }),
    listing({ id: 'at-max', price: 400000 })
  ]

  it('keeps homes up to the stretch ceiling, labels them, and ranks them after in-budget homes', () => {
    const { output } = runSearch({ criteria, listings })
    expect(output.homes.map(h => [h.id, h.stretch_price])).toEqual([
      ['in-budget', false],
      ['at-max', false],
      ['stretch', true]
    ])
    expect(output.homes[2]?.why).toContain('within the stretch price')
    expect(output.funnel.hard.find(s => s.id === 'price')).toMatchObject({ remaining: 3, removed: 2 })
    expect(output.criteria_report.applied.find(a => a.id === 'price')?.label).toBe('price $200,000 to $400,000 (stretch to $500,000)')
  })

  it('ranks a stretch home after in-budget homes even when it scores higher', () => {
    // The stretch home has the 4 bedrooms the user would like; the in-budget one has 3.
    const { output } = runSearch({
      criteria: { ...criteria, price: { max: 400000 }, nice_to_have: { bedrooms: { min: 4 } } },
      listings: [listing({ id: 'stretch-4bd', price: 460000, bedrooms: 4 }), listing({ id: 'budget-3bd', price: 390000, bedrooms: 3 })]
    })
    expect(output.homes.map(h => [h.id, h.score, h.stretch_price])).toEqual([
      ['budget-3bd', 0, false],
      ['stretch-4bd', 1, true]
    ])
  })

  it('sorts by price when asked, stretch or not', () => {
    const { output } = runSearch({ criteria: { ...criteria, sort: 'price_desc' }, listings })
    expect(output.homes.map(h => h.id)).toEqual(['stretch', 'at-max', 'in-budget'])
  })
})

describe('runSearch: nice to have', () => {
  const required: SearchHomesInput = {
    locations: [{ city: 'Seattle', state: 'WA' }],
    listing_type: 'sale',
    price: { max: 1200000 },
    bedrooms: { min: 3 },
    mentioned_protected_characteristics: []
  }

  it('a nice-to-have pool removes nothing', () => {
    const listings = seattleListings()
    const without = runSearch({ criteria: required, listings }).output
    const withPool = runSearch({ criteria: { ...required, nice_to_have: { other_criteria: ['pool'] } }, listings }).output
    expect(withPool.total_found).toBe(without.total_found)
    expect(withPool.funnel.hard).toEqual(without.funnel.hard)
    expect(withPool.homes.map(h => h.id)).toEqual(without.homes.map(h => h.id))
    expect(withPool.criteria_report.unverified).toEqual([
      expect.objectContaining({ id: 'nice:other:1', label: 'pool', preference: true })
    ])
    expect(withPool.applied_filters.lines).toContain('Nice to have, not verified: pool')
  })

  it('scores listing-based preferences without filtering on them', () => {
    const listings = seattleListings()
    const { output } = runSearch({
      criteria: { ...required, nice_to_have: { bedrooms: { min: 5 }, property_types: ['Condo'] } },
      listings
    })
    expect(output.total_found).toBe(8)
    expect(output.homes[0]?.id).toBe('sea-05')
    expect(output.homes[0]?.matched).toEqual(['nice:bedrooms'])
    expect(output.funnel.soft.map(s => [s.id, s.met, s.not_met])).toEqual([
      ['nice:property_types', 0, 8],
      ['nice:bedrooms', 1, 7]
    ])
  })
})

describe('runSearch: edges', () => {
  const base: SearchHomesInput = {
    locations: [{ city: 'Marfa', state: 'TX' }],
    listing_type: 'rent',
    price: { max: 2000 },
    max_hoa: 100,
    limit: 2,
    mentioned_protected_characteristics: []
  }

  it('keeps homes missing a value and counts them as unknown', () => {
    const listings = [
      listing({ id: 'r1', city: 'Marfa', state: 'TX', price: 1500, hoa: { fee: 50 } }),
      listing({ id: 'r2', city: 'Marfa', state: 'TX', price: 1600, hoa: null }),
      listing({ id: 'r3', city: 'Marfa', state: 'TX', price: 1700, hoa: { fee: 300 } })
    ]
    const { output } = runSearch({ criteria: base, listings })
    expect(output.funnel.hard.find(s => s.id === 'max_hoa')).toMatchObject({ ran_at: 'local', remaining: 2, removed: 1, unknown_kept: 1, missing_removed: 0 })
    expect(output.homes.find(h => h.id === 'r2')?.unknown).toEqual(['max_hoa'])
    expect(output.homes[0]?.why).toMatch(/^\$1,500\/mo/)
  })

  it('removes homes missing a value for a filter RentCast could apply, as RentCast would, and counts them', () => {
    const listings = [
      listing({ id: 'b1', city: 'Marfa', state: 'TX', price: 1500, bedrooms: 3 }),
      listing({ id: 'b2', city: 'Marfa', state: 'TX', price: 1600, bedrooms: null }),
      listing({ id: 'b3', city: 'Marfa', state: 'TX', price: 1700, bedrooms: 1 })
    ]
    const { output } = runSearch({ criteria: { ...base, max_hoa: undefined, bedrooms: { min: 2 } }, listings })
    expect(output.funnel.hard.find(s => s.id === 'bedrooms')).toMatchObject({ ran_at: 'local', remaining: 1, removed: 2, unknown_kept: 0, missing_removed: 1 })
    expect(output.homes.map(h => h.id)).toEqual(['b1'])
  })

  it('keeps condos and apartments under a lot-size filter, reported as not applicable', () => {
    const listings = [
      listing({ id: 'l1', city: 'Marfa', state: 'TX', price: 1500, propertyType: 'Single Family', lotSize: 6000 }),
      listing({ id: 'l2', city: 'Marfa', state: 'TX', price: 1500, propertyType: 'Single Family', lotSize: 2000 }),
      listing({ id: 'l3', city: 'Marfa', state: 'TX', price: 1500, propertyType: 'Single Family', lotSize: null }),
      listing({ id: 'l4', city: 'Marfa', state: 'TX', price: 1500, propertyType: 'Condo', lotSize: null }),
      listing({ id: 'l5', city: 'Marfa', state: 'TX', price: 1500, propertyType: 'Apartment', lotSize: null }),
      listing({ id: 'l6', city: 'Marfa', state: 'TX', price: 1500, propertyType: 'Townhouse', lotSize: null })
    ]
    const { output } = runSearch({ criteria: { ...base, max_hoa: undefined, limit: 10, lot_size: { min: 5000 } }, listings })
    expect(SearchHomesOutputSchema.parse(output)).toEqual(output)
    expect(output.homes.map(h => h.id).sort()).toEqual(['l1', 'l4', 'l5'])
    const step = output.funnel.hard.find(s => s.id === 'lot_size')
    // l2 is too small; l3 (a house) and l6 (a townhouse) lack a lot size and are removed as before.
    expect(step).toMatchObject({ remaining: 3, removed: 3, missing_removed: 2, unknown_kept: 0, not_applicable_kept: 2 })
    expect(step?.label).toBe('lot 5,000+ sq ft (not applicable to condos and apartments, which are kept)')
    expect(output.criteria_report.applied.find(a => a.id === 'lot_size')?.label).toBe(step?.label)
    expect(output.applied_filters.lines).toContain(`Filter (by this server): ${step?.label}`)
    expect(output.homes.find(h => h.id === 'l4')).toMatchObject({ not_applicable: ['lot_size'], unknown: [] })
    expect(output.homes.find(h => h.id === 'l1')?.not_applicable).toEqual([])
  })

  it('applies a lot filter to every home, with the plain label, when the types searched have lots', () => {
    const listings = [
      listing({ id: 'k1', city: 'Marfa', state: 'TX', price: 1500, propertyType: 'Single Family', lotSize: 6000 }),
      listing({ id: 'k2', city: 'Marfa', state: 'TX', price: 1500, propertyType: 'Condo', lotSize: null })
    ]
    const { output } = runSearch({ criteria: { ...base, max_hoa: undefined, property_types: ['Single Family'], lot_size: { min: 5000 } }, listings })
    const step = output.funnel.hard.find(s => s.id === 'lot_size')
    expect(step).toMatchObject({ label: 'lot 5,000+ sq ft', not_applicable_kept: 0 })
    expect(output.homes.map(h => h.id)).toEqual(['k1'])
  })

  it('keeps today\'s rule for other fields: a condo with no bedroom count is still removed', () => {
    const listings = [listing({ id: 'c1', city: 'Marfa', state: 'TX', price: 1500, propertyType: 'Condo', bedrooms: null })]
    const { output } = runSearch({ criteria: { ...base, max_hoa: undefined, bedrooms: { min: 1 } }, listings })
    expect(output.homes).toEqual([])
    expect(output.funnel.hard.find(s => s.id === 'bedrooms')).toMatchObject({ missing_removed: 1, not_applicable_kept: 0 })
  })

  it('applies the limit after ranking and reports the total', () => {
    const listings = [1, 2, 3, 4].map(i => listing({ id: `m${i}`, city: 'Marfa', state: 'TX', price: 1000 + i }))
    const { output, listings: returned } = runSearch({ criteria: base, listings })
    expect(output.total_found).toBe(4)
    expect(output.returned).toBe(2)
    expect(returned.map(l => l.id)).toEqual(output.homes.map(h => h.id))
    // The model-visible summary states the same two numbers the widget header shows ("Top 2 of 4").
    expect(output.summary).toBe('4 homes for rent matched every filter; the top 2 are shown.')
    expect(output.summary_instruction).toBe('Say "4 matches, showing 2", not the number of listings fetched.')
  })

  it('summarises the match count with total_found and returned, never the listings fetched', () => {
    const listings = [
      ...[1, 2, 3].map(i => listing({ id: `s${i}`, city: 'Marfa', state: 'TX', price: 1000 + i })),
      ...[1, 2, 3, 4].map(i => listing({ id: `x${i}`, city: 'Marfa', state: 'TX', price: 9000 + i }))
    ]
    const all = runSearch({ criteria: { ...base, limit: 10 }, listings }).output
    expect(all.funnel.fetched).toBe(7)
    expect(all.total_found).toBe(3)
    expect(all.summary).toBe('3 homes for rent matched every filter, all shown.')
    expect(all.summary_instruction).toBe('Say "3 matches", not the number of listings fetched.')
    expect(all.summary).not.toMatch(/\b7\b/)
    const one = runSearch({ criteria: { ...base, listing_type: 'sale', price: { max: 1001 } }, listings }).output
    expect(one.summary).toBe('1 home for sale matched every filter, all shown.')
    expect(one.summary_instruction).toBe('Say "1 match", not the number of listings fetched.')
    const none = runSearch({ criteria: { ...base, price: { max: 10 } }, listings }).output
    expect(none.summary).toBe('No homes for rent matched every filter.')
  })

  it('drops duplicate listings from overlapping requests', () => {
    const one = listing({ id: 'dup', city: 'Marfa', state: 'TX', price: 1000 })
    const { output } = runSearch({ criteria: base, listings: [one, { ...one }] })
    expect(output.funnel.fetched).toBe(1)
  })

  it('says the source returned nothing, instead of pointing at a filter, when nothing was fetched', () => {
    const { output } = runSearch({ criteria: base, listings: [] })
    expect(output.notices).toEqual([NO_LISTINGS_NOTICE])
    expect(output.notices).not.toContain(EMPTY_RESULT_NOTICE)
  })

  it('says only that the allowance is used up when the cap was reached and nothing was saved', () => {
    const allowance = 'This server has used its listing-request allowance for now, so only saved listings could be searched.'
    const { output } = runSearch({
      criteria: base,
      listings: [],
      source: { capped: false, fromCache: false, dataAsOf: null, spendCapReached: true, notices: [allowance] }
    })
    expect(output.notices).toEqual([allowance])
    expect(output.summary).toBe(CAP_REACHED_NOTHING_SAVED_SENTENCE)
    expect(output.summary_instruction).toMatch(/do not suggest a wider area/)
    expect(SearchHomesOutputSchema.safeParse(output).success).toBe(true)
  })

  it('adds notices for an empty result and a capped page, and copies source facts', () => {
    const { output } = runSearch({
      criteria: base,
      listings: [listing({ city: 'Marfa', state: 'TX', price: 5000 })],
      source: { capped: true, fromCache: true, dataAsOf: '2026-12-11T00:00:00.000Z', spendCapReached: true, notices: ['cache only'] }
    })
    expect(output.homes).toEqual([])
    expect(output.notices).toEqual(['cache only', CAPPED_NOTICE, EMPTY_RESULT_NOTICE])
    expect(output).toMatchObject({ capped: true, from_cache: true, data_as_of: '2026-12-11T00:00:00.000Z', spend_cap_reached: true })
    expect(SearchHomesOutputSchema.safeParse(output).success).toBe(true)
  })
})

describe('runSearch: backstops', () => {
  const plain: SearchHomesInput = { locations: [{ city: 'Seattle', state: 'WA' }], listing_type: 'sale', mentioned_protected_characteristics: [] }
  const homes = [listing({ id: 'a' })]

  it('declines a search with a protected characteristic, whoever calls it', () => {
    expect(() => runSearch({ criteria: { ...plain, mentioned_protected_characteristics: ['religion'] }, listings: homes })).toThrow(SearchDeclinedError)
  })

  it('declines steering written only as free text, required or nice to have', () => {
    for (const text of ['mostly white neighborhood', 'no families with kids']) {
      expect(() => runSearch({ criteria: { ...plain, other_criteria: [text] }, listings: homes }), text).toThrow(SearchDeclinedError)
      expect(() => runSearch({ criteria: { ...plain, nice_to_have: { other_criteria: [text] } }, listings: homes }), text).toThrow(SearchDeclinedError)
    }
  })

  it('still runs lawful requests and safety wording', () => {
    for (const text of ['wheelchair accessible', '55+ community', 'near a church', '3 adults, no kids', 'low crime']) {
      expect(runSearch({ criteria: { ...plain, other_criteria: [text] }, listings: homes }).output.returned, text).toBe(1)
    }
  })

  it('fails loudly for a city with a radius and no resolved areas, instead of keeping every home', () => {
    const criteria = { ...plain, locations: [{ city: 'Seattle', state: 'WA', radius_miles: 2 }] }
    expect(() => runSearch({ criteria, listings: homes })).toThrow(UnresolvedLocationError)
    const { output } = runSearch({ criteria, listings: [listing({ id: 'near' }), listing({ id: 'nyc', latitude: 40.75, longitude: -73.99 })], areas: [{ latitude: 47.66, longitude: -122.34, radius_miles: 2 }] })
    expect(output.homes.map(h => h.id)).toEqual(['near'])
  })

  it('checks a ZIP with a radius as the ZIP alone, as the planner searches it', () => {
    const { output } = runSearch({
      criteria: { ...plain, locations: [{ zip_code: '98103', radius_miles: 2 }] },
      listings: [listing({ id: 'in-zip' }), listing({ id: 'nyc', zipCode: '10001', city: 'New York', state: 'NY', latitude: 40.75, longitude: -73.99 })]
    })
    expect(output.homes.map(h => h.id)).toEqual(['in-zip'])
    expect(output.funnel.hard[0]).toMatchObject({ id: 'location', removed: 1, unknown_kept: 0, label: 'in ZIP 98103' })
  })

  it('reports a place kind enrichment never measured as unverified, and leaves it out of the scores', () => {
    const { output } = runSearch({
      criteria: { ...plain, near: [{ kind: 'grocery', max_miles: 1 }, { kind: 'park', max_miles: 1 }] },
      listings: [listing({ id: 'x' })],
      enrichment: { homes: new Map([['x', { nearest: { park: { miles: 0.5 } } }]]) }
    })
    expect(output.criteria_report.scored.map(s => s.id)).toEqual(['near:park'])
    expect(output.criteria_report.unverified).toEqual([{ id: 'near:grocery', label: 'within 1 mi of a grocery store', preference: false, reason: NOT_MEASURED_REASON }])
    expect(output.homes[0]).toMatchObject({ score: 1, unknown: [] })
    expect(output.funnel.soft.map(s => s.id)).toEqual(['near:park'])
  })
})

describe('rankHomes', () => {
  it('orders by newest and largest with missing values last', () => {
    const plan = { soft: [] }
    const crit = {}
    const homes = scoreHomes([
      listing({ id: 'a', daysOnMarket: 10, squareFootage: 1000 }),
      listing({ id: 'b', daysOnMarket: null, squareFootage: 3000 }),
      listing({ id: 'c', daysOnMarket: 2, squareFootage: null })
    ], plan, crit)
    expect(rankHomes(homes, 'newest').map(h => h.listing.id)).toEqual(['c', 'a', 'b'])
    expect(rankHomes(homes, 'largest').map(h => h.listing.id)).toEqual(['b', 'a', 'c'])
  })

  it('treats a place kind that was looked for and not found as a miss', () => {
    const enrichment: HomeEnrichment = { nearest: { park: null } }
    const { output } = runSearch({
      criteria: { locations: [{ city: 'Seattle', state: 'WA' }], listing_type: 'sale', near: [{ kind: 'park', max_miles: 1 }], mentioned_protected_characteristics: [] },
      listings: [listing({ id: 'x' })],
      enrichment: { homes: new Map([['x', enrichment]]) }
    })
    expect(output.homes[0]?.distances[0]).toEqual({ kind: 'park', miles: null, max_miles: 1, met: false })
    expect(output.homes[0]?.why).toContain('Misses: no park nearby.')
  })
})
