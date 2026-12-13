import { describe, expect, it } from 'vitest'
import { milesBetween, normalizeCriteria, type SearchHomesInput } from '../../../src/core/index.js'
import { normalizeQuery, queryKey } from '../../../src/rentcast/index.js'
import { FAMILY_QUESTION_MESSAGE, PLACE_UNVERIFIED_REASON, SAFETY_UNVERIFIED_REASON, TOWN_DISTANCE_NOTICE, buildListingQueries, freeTextReason, isCrimeOrSafetyCriterion, planLocations, screenSearch } from '../../../src/search/index.js'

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
    expect(plan.areas?.map(a => a.label)).toEqual([expect.stringMatching(/^within [\d.]+ mi of Hamilton township, Mercer County, NJ$/)])
    expect(plan.notices).toContain(TOWN_DISTANCE_NOTICE)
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
    // Labelled as the distance check it is, not as the town's boundary.
    expect(plan.areas?.map(a => a.label?.replace(/^within [\d.]+ mi of /, ''))).toEqual([
      'Hamilton township, Mercer County, NJ',
      'Lawrence township, Mercer County, NJ',
      'Ewing township, Mercer County, NJ'
    ])
    expect(plan.areas?.every(a => a.label === `within ${a.radius_miles} mi of ${a.label?.replace(/^within [\d.]+ mi of /, '')}`)).toBe(true)
  })

  it('keeps a home by distance from a town centre, and says so: a point in north Oakland is within Berkeley\'s circle', () => {
    const plan = planLocations([
      { city: 'Berkeley', state: 'CA' },
      { city: 'Albany', state: 'CA' },
      { city: 'El Cerrito', state: 'CA', county: 'Contra Costa' }
    ])
    if (plan.status !== 'planned') throw new Error(plan.message)
    const berkeley = plan.areas!.find(a => a.label?.endsWith('Berkeley city, Alameda County, CA'))!
    expect(berkeley.label).toBe(`within ${berkeley.radius_miles} mi of Berkeley city, Alameda County, CA`)
    // About 2.7 miles from the Census centre of Berkeley, inside Oakland's city limits (Rockridge).
    expect(milesBetween(37.8527, -122.2510, berkeley.latitude, berkeley.longitude)).toBeLessThan(berkeley.radius_miles)
    expect(plan.notices).toContain(TOWN_DISTANCE_NOTICE)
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
    // The point and the town get circles; the ZIP is matched by ZIP alongside them.
    expect(plan.areas?.map(a => a.radius_miles)).toEqual([5, 10])
    expect(plan.townsCheckedLocally).toBe(false)
  })

  it('says when a radius around a ZIP cannot be honoured', () => {
    const plan = planLocations([{ zip_code: '78704', radius_miles: 3 }])
    if (plan.status !== 'planned') throw new Error('expected planned')
    expect(plan.notices[0]).toMatch(/ZIP 78704/)
    expect(plan.areas).toBeUndefined()
  })
})

describe('buildListingQueries', () => {
  it('sends only location, listing type, status and price (up to the stretch); every other filter runs here', () => {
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
    expect(normalizeQuery(queries[0]!)).toEqual({
      kind: 'sale',
      location: { kind: 'city', city: 'Austin', state: 'TX' },
      price: { min: 200000, max: 450000 },
      status: 'Active',
      limit: 500,
      offset: 0
    })
    expect([...remoteCriteria].sort()).toEqual(['location', 'price'])
  })

  it('sends the same broad query whatever the other filters are, so the cache is shared', () => {
    const a = buildListingQueries(criteria({ bedrooms: { min: 3 } }), [{ kind: 'zip', zipCode: '78704' }])
    const b = buildListingQueries(criteria({ property_types: ['Condo'], year_built: { min: 2000 } }), [{ kind: 'zip', zipCode: '78704' }])
    expect(queryKey(normalizeQuery(a.queries[0]!))).toBe(queryKey(normalizeQuery(b.queries[0]!)))
    expect(queryKey(normalizeQuery(a.queries[0]!))).toBe('/v1/listings/sale?zipCode=78704&status=Active&limit=500')
  })

  it('maps rentals to the long-term rental endpoint and keeps property types local', () => {
    const c = criteria({ listing_type: 'rent', property_types: ['Land'], price: { max: 2500 } })
    const { queries, remoteCriteria } = buildListingQueries(c, [{ kind: 'zip', zipCode: '78704' }])
    expect(queries[0]).toMatchObject({ kind: 'rental', price: { max: 2500 } })
    expect(queries[0]).not.toHaveProperty('propertyTypes')
    expect(remoteCriteria.has('property_types')).toBe(false)
  })

  it('sends no price when none was given', () => {
    const { queries, remoteCriteria } = buildListingQueries(criteria({ days_on_market: { max: 0 } }), [{ kind: 'zip', zipCode: '78704' }])
    expect(queries[0]).not.toHaveProperty('price')
    expect(queries[0]).not.toHaveProperty('daysOld')
    expect([...remoteCriteria]).toEqual(['location'])
  })
})

describe('screenSearch', () => {
  it('lets a plain search through', () => {
    expect(screenSearch(criteria({ other_criteria: ['pool', 'basement', 'safe room'] }))).toBeNull()
  })

  it('refuses when a protected characteristic was mentioned', () => {
    expect(screenSearch(criteria({ mentioned_protected_characteristics: ['national origin'] }))?.reason).toBe('protected_characteristic')
  })

  it('lets crime and safety criteria through, required or nice to have, and gives them their own reason', () => {
    for (const text of ['low crime', 'safe neighborhood', 'safety', 'not a dangerous area', 'crime rate']) {
      expect(screenSearch(criteria({ other_criteria: [text] })), text).toBeNull()
      expect(isCrimeOrSafetyCriterion(text), text).toBe(true)
      expect(freeTextReason(text), text).toBe(SAFETY_UNVERIFIED_REASON)
    }
    expect(screenSearch(criteria({ nice_to_have: { other_criteria: ['safest part of town'] } }))).toBeNull()
    expect(freeTextReason('pool')).toBeUndefined()
    expect(SAFETY_UNVERIFIED_REASON).toMatch(/police/)
  })

  it('gives place-based wishes the map has no data for a map reason, not the photos one', () => {
    for (const text of ['near the beach', 'close to the lake', 'walking distance to downtown', '10 minutes from the airport', 'a few blocks from the ocean']) {
      expect(freeTextReason(text), text).toBe(PLACE_UNVERIFIED_REASON)
    }
    for (const text of ['pool', 'ocean view', 'big backyard', 'updated kitchen']) expect(freeTextReason(text), text).toBeUndefined()
    expect(freeTextReason('near a low-crime area')).toBe(SAFETY_UNVERIFIED_REASON)
  })

  it('still refuses steering when it comes with safety wording', () => {
    expect(screenSearch(criteria({ other_criteria: ['safe neighborhood', 'mostly white neighborhood'] }))?.reason).toBe('protected_characteristic')
    expect(screenSearch(criteria({ other_criteria: ['low crime'], mentioned_protected_characteristics: ['race'] }))?.reason).toBe('protected_characteristic')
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

  it('recognizes safety wording in either order, and crime words such as gangs', () => {
    for (const text of ['neighborhood that feels safe', 'a community that is safe', 'safe to walk at night', 'no gangs', 'secure area']) {
      expect(screenSearch(criteria({ other_criteria: [text] })), text).toBeNull()
      expect(isCrimeOrSafetyCriterion(text), text).toBe(true)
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
      expect(isCrimeOrSafetyCriterion(text), text).toBe(false)
    }
  })

  it('refuses avoiding families or children, or limiting an area to them, but not household facts', () => {
    for (const text of [
      'no families with kids',
      'few young families',
      'not many kids on the street',
      'child-free neighborhood',
      'avoid families',
      'no kids nearby',
      'not many families',
      'too many kids around',
      'only families with children',
      'families only',
      'lots of families, mostly white neighborhood',
      'neighborhood with many families and no immigrants'
    ]) {
      expect(screenSearch(criteria({ other_criteria: [text] }))?.reason, text).toBe('protected_characteristic')
    }
    for (const text of ['3 adults, no kids', 'no kids, two dogs', 'family room', 'no family room needed', 'single-family home', 'no HOA']) {
      expect(screenSearch(criteria({ other_criteria: [text] })), text).toBeNull()
    }
  })

  it('refuses steering away from families or children, quantified or not, instead of asking', () => {
    for (const text of [
      // From the review of PR #28: these were refused before the family-wish exemption.
      'away from lots of families',
      'not near many kids',
      'nowhere near lots of kids',
      'free of lots of kids',
      // More avoidance, limiting or negating phrasings.
      'far from lots of families',
      'not close to many young families',
      'without lots of kids',
      'avoid lots of families',
      'no lots of kids',
      'fewer families with kids',
      'less kids, more retirees',
      'too many kids',
      'not many kids',
      'not a lot of kids',
      'don\'t want lots of kids around',
      'do not want many families nearby',
      'tired of lots of kids',
      'escape the many families',
      'somewhere without many kids',
      'lots of families, but not next door',
      'many kids? no thanks',
      'nothing with lots of kids',
      'away from kids',
      'far from families with young children',
      'sick of teenagers',
      'a street free of young children'
    ]) {
      expect(screenSearch(criteria({ other_criteria: [text] })), text).toMatchObject({ status: 'refused', reason: 'protected_characteristic' })
      expect(screenSearch(criteria({ nice_to_have: { other_criteria: [text] } }))?.status, text).toBe('refused')
    }
  })

  it('asks about concrete features for family suitability, but not for a family room', () => {
    expect(screenSearch(criteria({ other_criteria: ['good for a family'] }))).toMatchObject({ status: 'needs_clarification', reason: 'family_suitability' })
    expect(screenSearch(criteria({ other_criteria: ['kid-friendly'] }))?.status).toBe('needs_clarification')
    expect(screenSearch(criteria({ other_criteria: ['family neighborhood'] }))?.status).toBe('needs_clarification')
    expect(screenSearch(criteria({ other_criteria: ['good for raising kids'] }))?.status).toBe('needs_clarification')
    expect(screenSearch(criteria({ other_criteria: ['family room', 'big kitchen'] }))).toBeNull()
  })

  it('asks the same question for "lots of families" and the like, instead of refusing', () => {
    for (const text of [
      'lots of families',
      'neighborhood with lots of families',
      'neighbourhood with many families',
      'a lot of young families around',
      'plenty of kids on the street',
      'area with lots of families with kids',
      'near other families'
    ]) {
      expect(screenSearch(criteria({ other_criteria: [text] })), text).toMatchObject({ status: 'needs_clarification', reason: 'family_suitability' })
      expect(screenSearch(criteria({ nice_to_have: { other_criteria: [text] } }))?.status, text).toBe('needs_clarification')
    }
    // More positive wishes, which must still get the question, not a refusal.
    for (const text of [
      'lots of kids around',
      'a street with many young families',
      'tons of families nearby',
      'neighborhood full of kids',
      'want more families on the block',
      'close to lots of families',
      'lots of families and good schools'
    ]) {
      expect(screenSearch(criteria({ other_criteria: [text] })), text).toMatchObject({ status: 'needs_clarification', reason: 'family_suitability' })
    }
    expect(FAMILY_QUESTION_MESSAGE).toMatch(/bedrooms.*quiet street.*school.*park/)
    // Declaring familial status is still refused: the tool description tells the model not to for these.
    expect(screenSearch(criteria({ other_criteria: ['lots of families'], mentioned_protected_characteristics: ['familial status'] }))?.status).toBe('refused')
  })
})
