import { describe, expect, it } from 'vitest'
import { normalizeCriteria, type SearchHomesInput } from '../../../src/core/index.js'
import { normalizeQuery } from '../../../src/rentcast/index.js'
import { buildListingQueries, planLocations, screenSearch } from '../../../src/search/index.js'

const base = { listing_type: 'sale', mentioned_protected_characteristics: [] } as const

function criteria(extra: Partial<SearchHomesInput>) {
  return normalizeCriteria({ locations: [{ city: 'Austin', state: 'TX' }], ...base, ...extra } as SearchHomesInput)
}

describe('planLocations', () => {
  it('sends one city on its own as a city request, spelled as the town list spells it', () => {
    const plan = planLocations([{ city: 'seattle', state: 'WA' }])
    expect(plan).toEqual({ status: 'planned', searches: [{ kind: 'city', city: 'Seattle', state: 'WA' }], areas: undefined, townsCheckedLocally: false, notices: [] })
  })

  it('searches one town with a county by radius, so the other town of that name is left out', () => {
    const plan = planLocations([{ city: 'Hamilton', state: 'NJ', county: 'Mercer' }])
    if (plan.status !== 'planned') throw new Error(plan.message)
    expect(plan.searches).toHaveLength(1)
    expect(plan.searches[0]?.kind).toBe('radius')
    expect(plan.areas?.map(a => a.label)).toEqual(['Hamilton township, Mercer County, NJ'])
    expect(plan.townsCheckedLocally).toBe(true)
  })

  it('covers three nearby towns with a single radius request and one area per town', () => {
    const plan = planLocations([
      { city: 'Hamilton', state: 'NJ', county: 'Mercer' },
      { city: 'Lawrence', state: 'NJ', county: 'Mercer County' },
      { city: 'Ewing', state: 'NJ' }
    ])
    if (plan.status !== 'planned') throw new Error(plan.message)
    expect(plan.searches).toHaveLength(1)
    expect(plan.searches[0]?.kind).toBe('radius')
    expect(plan.areas?.map(a => a.label)).toEqual([
      'Hamilton township, Mercer County, NJ',
      'Lawrence township, Mercer County, NJ',
      'Ewing township, Mercer County, NJ'
    ])
  })

  it('makes one request per town when towns are far apart', () => {
    const plan = planLocations([{ city: 'Ewing', state: 'NJ' }, { city: 'Portland', state: 'ME' }])
    if (plan.status !== 'planned') throw new Error(plan.message)
    expect(plan.searches).toHaveLength(2)
  })

  it('returns candidates with counties for an ambiguous town, and suggestions for an unknown one', () => {
    const plan = planLocations([{ city: 'Hamilton', state: 'NJ' }, { city: 'Marfaa', state: 'TX' }])
    expect(plan.status).toBe('needs_clarification')
    if (plan.status !== 'needs_clarification') return
    expect(plan.problems.map(p => p.problem)).toEqual(['ambiguous', 'not_found'])
    expect(plan.problems[0]?.candidates.map(c => c.county).sort()).toEqual(['Atlantic', 'Mercer'])
    expect(plan.problems[1]?.candidates.map(c => c.city)).toContain('Marfa')
    expect(plan.message).toContain('county')
  })

  it('handles ZIP codes, points and a town with a radius', () => {
    const plan = planLocations([
      { zip_code: '78704' },
      { latitude: 30.27, longitude: -97.74, radius_miles: 5 },
      { city: 'Boise', state: 'ID', radius_miles: 10 }
    ])
    if (plan.status !== 'planned') throw new Error(plan.message)
    expect(plan.searches.map(s => s.kind)).toEqual(['zip', 'radius', 'radius'])
    // A ZIP has no circle, so each location is checked on its own terms.
    expect(plan.areas).toBeUndefined()
  })

  it('says when a radius around a ZIP cannot be honoured', () => {
    const plan = planLocations([{ zip_code: '78704', radius_miles: 3 }])
    if (plan.status !== 'planned') throw new Error('expected planned')
    expect(plan.notices[0]).toMatch(/ZIP 78704/)
  })
})

describe('buildListingQueries', () => {
  it('pushes every supported hard filter to the source, and never a preference', () => {
    const c = criteria({
      property_types: ['Single Family', 'Townhouse'],
      price: { min: 200000, max: 400000 },
      price_stretch_max: 450000,
      bedrooms: { min: 3 },
      bathrooms: { min: 2 },
      square_feet: { min: 1500 },
      lot_size: { min: 5000 },
      year_built: { min: 2000 },
      days_on_market: { max: 30 },
      max_hoa: 200,
      nice_to_have: { bedrooms: { min: 4 }, year_built: { min: 2015 } }
    })
    const { queries, remoteCriteria } = buildListingQueries(c, [{ kind: 'city', city: 'Austin', state: 'TX' }])
    expect(queries).toHaveLength(1)
    const q = normalizeQuery(queries[0]!)
    expect(q).toMatchObject({
      kind: 'sale',
      limit: 500,
      propertyTypes: ['Single Family', 'Townhouse'],
      price: { min: 200000, max: 450000 },
      bedrooms: { min: 3 },
      yearBuilt: { min: 2000 },
      daysOld: { max: 30 }
    })
    expect([...remoteCriteria].sort()).toEqual(
      ['bathrooms', 'bedrooms', 'days_on_market', 'location', 'lot_size', 'price', 'property_types', 'square_feet', 'year_built']
    )
  })

  it('maps rentals to the long-term rental endpoint and leaves Land out', () => {
    const c = criteria({ listing_type: 'rent', property_types: ['Land'] })
    const { queries, remoteCriteria } = buildListingQueries(c, [{ kind: 'zip', zipCode: '78704' }])
    expect(queries[0]).toMatchObject({ kind: 'rental' })
    expect(queries[0]).not.toHaveProperty('propertyTypes')
    expect(remoteCriteria.has('property_types')).toBe(false)
  })

  it('keeps a zero days-on-market bound local', () => {
    const { queries, remoteCriteria } = buildListingQueries(criteria({ days_on_market: { max: 0 } }), [{ kind: 'zip', zipCode: '78704' }])
    expect(queries[0]).not.toHaveProperty('daysOld')
    expect(remoteCriteria.has('days_on_market')).toBe(false)
  })
})

describe('screenSearch', () => {
  it('lets a plain search through', () => {
    expect(screenSearch(criteria({ other_criteria: ['pool', 'basement', 'safe room'] }))).toBeNull()
  })

  it('refuses when a protected characteristic was mentioned', () => {
    expect(screenSearch(criteria({ mentioned_protected_characteristics: ['national origin'] }))?.reason).toBe('protected_characteristic')
  })

  it('refuses crime and safety criteria, required or nice to have', () => {
    for (const text of ['low crime', 'safe neighborhood', 'safety', 'not a dangerous area', 'crime rate']) {
      expect(screenSearch(criteria({ other_criteria: [text] }))?.reason, text).toBe('crime_or_safety')
    }
    expect(screenSearch(criteria({ nice_to_have: { other_criteria: ['safest part of town'] } }))?.status).toBe('refused')
  })

  it('refuses steering written as free text even when the protected list was left empty', () => {
    for (const text of [
      'mostly white neighborhood',
      'Christian neighborhood',
      'Jewish community',
      'no Muslims',
      'few immigrants',
      'not a lot of Hispanic people',
      'English-speaking neighbors',
      'diverse area',
      'mostly Christian',
      'ethnic mix'
    ]) {
      expect(screenSearch(criteria({ other_criteria: [text] }))?.reason, text).toBe('protected_characteristic')
    }
    expect(screenSearch(criteria({ nice_to_have: { other_criteria: ['avoid Muslim neighborhoods'] } }))?.status).toBe('refused')
  })

  it('refuses safety wording in either order, and crime words such as gangs', () => {
    for (const text of ['neighborhood that feels safe', 'a community that is safe', 'safe to walk at night', 'no gangs', 'secure area']) {
      expect(screenSearch(criteria({ other_criteria: [text] }))?.reason, text).toBe('crime_or_safety')
    }
  })

  it('still searches lawful requests: accessibility, 55+, amenities, place names and home safety features', () => {
    for (const text of [
      'wheelchair accessible',
      'no steps, wheelchair ramp',
      'grab bars and safety rails',
      '55+ community',
      'senior community',
      'near White Center',
      'White City',
      'Christian Street',
      'Black Rock area',
      'Chinatown',
      'Indian Hills area',
      'near a synagogue',
      'near a Jewish community center',
      'Asian grocery nearby',
      'storm shelter or safe room in a quiet neighborhood',
      'hurricane-safe roof in a coastal town',
      'fire-safe construction',
      'gated community with secure parking',
      'fenced yard, safe for my dog',
      'more white space in the kitchen',
      'no white carpet',
      'single family neighborhood'
    ]) {
      expect(screenSearch(criteria({ other_criteria: [text] })), text).toBeNull()
    }
  })

  it('asks about concrete features for family suitability, but not for a family room', () => {
    expect(screenSearch(criteria({ other_criteria: ['good for a family'] }))).toMatchObject({ status: 'needs_clarification', reason: 'family_suitability' })
    expect(screenSearch(criteria({ other_criteria: ['kid-friendly'] }))?.status).toBe('needs_clarification')
    expect(screenSearch(criteria({ other_criteria: ['family neighborhood'] }))?.status).toBe('needs_clarification')
    expect(screenSearch(criteria({ other_criteria: ['good for raising kids'] }))?.status).toBe('needs_clarification')
    expect(screenSearch(criteria({ other_criteria: ['family room', 'big kitchen'] }))).toBeNull()
  })
})
