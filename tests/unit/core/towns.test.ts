// Homes near the towns the user named: kept by distance, then tagged by the city their listing
// gives, never dropped for it; homes listed in another state are removed. Synthetic listings with
// made-up street addresses in real towns; town centres are the bundled town list's.
import { describe, expect, it } from 'vitest'
import {
  PARTIAL_SENTENCE,
  SearchHomesOutputSchema,
  matchSummary,
  runSearch,
  townTagger,
  type NamedTown,
  type SearchArea,
  type SearchHomesInput
} from '../../../src/core/index.js'
import { listing } from './fixtures.js'

const berkeley: NamedTown = { name: 'Berkeley', state: 'CA', latitude: 37.86567, longitude: -122.29873 }
const albany: NamedTown = { name: 'Albany', state: 'CA', latitude: 37.89065, longitude: -122.31812 }
const elCerrito: NamedTown = { name: 'El Cerrito', state: 'CA', latitude: 37.91957, longitude: -122.30252 }
const eastBay = [berkeley, albany, elCerrito]
const eastBayAreas: SearchArea[] = [
  { latitude: berkeley.latitude, longitude: berkeley.longitude, radius_miles: 2.9, label: 'within 2.9 mi of Berkeley city, Alameda County, CA' },
  { latitude: albany.latitude, longitude: albany.longitude, radius_miles: 2, label: 'within 2 mi of Albany city, Alameda County, CA' },
  { latitude: elCerrito.latitude, longitude: elCerrito.longitude, radius_miles: 2.1, label: 'within 2.1 mi of El Cerrito city, Contra Costa County, CA' }
]
const eastBaySearch: SearchHomesInput = {
  locations: [{ city: 'Berkeley', state: 'CA' }, { city: 'Albany', state: 'CA' }, { city: 'El Cerrito', state: 'CA' }],
  listing_type: 'sale',
  mentioned_protected_characteristics: []
}

function home(id: string, city: string | null, lat: number, lon: number, extra: Parameters<typeof listing>[0] = {}) {
  return listing({
    id,
    city,
    state: 'CA',
    formattedAddress: `${id.length * 10} Example St, ${city ?? 'Unknown'}, CA`,
    addressLine1: `${id.length * 10} Example St`,
    zipCode: '94700',
    latitude: lat,
    longitude: lon,
    price: 1000000,
    ...extra
  })
}

describe('town tag', () => {
  it('tags a home listed in Oakland inside the Berkeley circle with its city, the nearest named town and the distance', () => {
    // About 2.8 mi south-east of Berkeley's centre (inside its 2.9 mi circle), listed as Oakland.
    const oakland = home('oak', 'Oakland', 37.8370, -122.2630)
    const tag = townTagger(eastBay)(oakland)
    expect(tag).toEqual({ listed_city: 'Oakland', nearest_town: 'Berkeley', miles: 2.8 })
  })

  it('does not tag a home listed in a named town, whatever the case or punctuation, nor one with no city', () => {
    const tag = townTagger(eastBay)
    expect(tag(home('a', 'BERKELEY', 37.87, -122.27))).toBeNull()
    expect(tag(home('b', ' el cerrito ', 37.92, -122.30))).toBeNull()
    expect(tag(home('c', null, 37.87, -122.27))).toBeNull()
    expect(tag(home('d', '', 37.87, -122.27))).toBeNull()
  })

  it('needs the state to match too: a home listed in a named town\'s name in another state is tagged', () => {
    const tag = townTagger(eastBay)(home('nj', 'Berkeley', 37.87, -122.27, { state: 'NJ' }))
    expect(tag?.listed_city).toBe('Berkeley')
  })

  it('matches a town\'s aliases and its name without a type word', () => {
    const ventura: NamedTown = { name: 'San Buenaventura (Ventura)', aliases: ['San Buenaventura', 'Ventura'], state: 'CA', latitude: 34.27, longitude: -119.25 }
    const boise: NamedTown = { name: 'Boise City', state: 'ID', latitude: 43.6, longitude: -116.23 }
    const tag = townTagger([ventura, boise])
    expect(tag(listing({ city: 'Ventura', state: 'CA' }))).toBeNull()
    expect(tag(listing({ city: 'Boise', state: 'ID' }))).toBeNull()
    expect(tag(listing({ city: 'Boise City', state: 'ID' }))).toBeNull()
  })

  it('reads "St.Louis" with no space as Saint Louis, like the town list does', () => {
    const stLouis: NamedTown = { name: 'St. Louis', state: 'MO', latitude: 38.63, longitude: -90.24 }
    const tag = townTagger([stLouis])
    expect(tag(listing({ city: 'St.Louis', state: 'MO' }))).toBeNull()
    expect(tag(listing({ city: 'Saint Louis', state: 'MO' }))).toBeNull()
    expect(tag(listing({ city: 'ST LOUIS', state: 'MO' }))).toBeNull()
  })

  it('gives no distance for a home without coordinates, and names the town only when there is one', () => {
    const noCoords = home('x', 'Kensington', 0, 0, { latitude: null, longitude: null })
    expect(townTagger(eastBay)(noCoords)).toEqual({ listed_city: 'Kensington', nearest_town: null, miles: null })
    expect(townTagger([berkeley])(noCoords)).toEqual({ listed_city: 'Kensington', nearest_town: 'Berkeley', miles: null })
  })
})

describe('runSearch over named towns', () => {
  const listings = [
    home('berk-1', 'Berkeley', 37.8700, -122.2700, { price: 1200000 }),
    home('alb-1', 'Albany', 37.8880, -122.3000, { price: 1100000 }),
    // Listed in Oakland, 2.8 mi from Berkeley's centre and cheaper than every in-town home.
    home('oak-1', 'Oakland', 37.8370, -122.2630, { price: 700000 }),
    // Listed with no city: not labelled, ranked as in-town.
    home('nocity', null, 37.8650, -122.2900, { price: 1300000 }),
    // A Nevada listing whose coordinates fall in the circles: removed by the state filter.
    home('nv-1', 'Reno', 37.8680, -122.2950, { state: 'NV', price: 600000 }),
    // No state: kept, reported as unknown for the state filter.
    home('nostate', 'Berkeley', 37.8690, -122.2800, { state: null, price: 1400000 }),
    // Far outside every circle.
    home('far', 'Fremont', 37.55, -121.98)
  ]

  function run(extra: Partial<SearchHomesInput> = {}, partial = false) {
    return runSearch({
      criteria: { ...eastBaySearch, ...extra },
      listings,
      areas: eastBayAreas,
      namedTowns: eastBay,
      remoteCriteria: new Set(['price']),
      ...(partial ? { source: { partial: true } } : {})
    })
  }

  it('keeps the Oakland home, tags it, and ranks it after the in-town homes', () => {
    const { output } = run()
    expect(SearchHomesOutputSchema.safeParse(output).success).toBe(true)
    const ids = output.homes.map(h => h.id)
    expect(ids).toContain('oak-1')
    expect(ids.at(-1)).toBe('oak-1')
    const oak = output.homes.find(h => h.id === 'oak-1')!
    expect(oak.outside_named_towns).toEqual({ listed_city: 'Oakland', nearest_town: 'Berkeley', miles: 2.8 })
    for (const h of output.homes.filter(x => x.id !== 'oak-1')) expect(h).not.toHaveProperty('outside_named_towns')
  })

  it('removes a home listed in another state as its own funnel step, and keeps one with no state', () => {
    const { output } = run()
    const step = output.funnel.hard.find(s => s.id === 'listing_state')!
    expect(step).toMatchObject({ label: 'listed in CA', ran_at: 'local', removed: 1, unknown_kept: 1 })
    expect(output.funnel.hard.map(s => s.id)).toEqual(['location', 'listing_state'])
    expect(output.homes.map(h => h.id)).not.toContain('nv-1')
    expect(output.homes.find(h => h.id === 'nostate')?.unknown).toContain('listing_state')
    expect(output.applied_filters.lines).toContain('Filter (by this server): listed in CA')
  })

  it('splits the count sentence between the named towns, nearby cities and homes with no city', () => {
    const { output } = run()
    expect(output.total_found).toBe(5)
    expect(output.summary).toBe('5 homes for sale matched every filter, all shown: 3 listed in Berkeley, Albany or El Cerrito, 1 listed in a nearby city, 1 with no city listed.')
    expect(output.summary_instruction).toMatch(/^Say "5 matches", not the number of listings fetched\. Also say that 1 is listed in a nearby city/)
    const top = run({ limit: 2 }).output
    expect(top.summary).toBe('5 homes for sale matched every filter: 3 listed in Berkeley, Albany or El Cerrito, 1 listed in a nearby city, 1 with no city listed. The top 2 are shown.')
  })

  it('does not split the count when every match is listed in a named town', () => {
    const { output } = runSearch({ criteria: eastBaySearch, listings: listings.slice(0, 2), areas: eastBayAreas, namedTowns: eastBay })
    expect(output.summary).toBe('2 homes for sale matched every filter, all shown.')
  })

  it('ranks the tagged home after the in-town ones only when the score ties: price order is untouched', () => {
    const { output } = run({ sort: 'price_asc' })
    expect(output.homes[0]?.id).toBe('oak-1')
  })

  it('says the results are partial in the count sentence and tells the model to say so', () => {
    const { output } = run({}, true)
    expect(output.summary.endsWith(PARTIAL_SENTENCE)).toBe(true)
    expect(output.summary_instruction).toMatch(/partial/)
  })

  it('leaves a search without named towns unchanged: no state filter, no tags', () => {
    const { output } = runSearch({ criteria: eastBaySearch, listings, areas: eastBayAreas })
    expect(output.funnel.hard.map(s => s.id)).toEqual(['location'])
    expect(output.homes.some(h => h.outside_named_towns)).toBe(false)
  })
})

describe('matchSummary', () => {
  it('says partial even when nothing matched', () => {
    const s = matchSummary(0, 0, 'rent', { partial: true })
    expect(s.sentence).toBe(`No homes for rent matched every filter in the part of the area that could be searched. ${PARTIAL_SENTENCE}`)
    expect(s.instruction).toMatch(/partial/)
  })

  it('writes the plain sentence without instructions to the model', () => {
    const s = matchSummary(22, 10, 'sale', { split: { towns: ['Hamilton', 'Lawrence'], outside: 4, noCity: 0 } })
    expect(s.sentence).toBe('22 homes for sale matched every filter: 18 listed in Hamilton or Lawrence, 4 listed in nearby cities. The top 10 are shown.')
    expect(s.sentence).not.toMatch(/Say|outside_named_towns/)
    expect(s.instruction).toMatch(/Say "22 matches, showing 10"/)
  })
})
