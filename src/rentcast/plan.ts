import type { ListingQueryInput } from './query.js'

// The fixture set: one RentCast request each. The synthetic generator and the recorder both
// follow this list, so a recorded file replaces its synthetic twin under the same name.
//
// Each query has the shape the search sends (src/search/queries.ts): location, sale or rental,
// Active status and the 500-listing page, and nothing else. A search adds at most a price range,
// which the fixture source applies locally; bedrooms, size, type and the rest are always filtered
// on this server, so one broad response per area answers every search there.

export interface FixturePlanEntry {
  name: string
  description: string
  query: ListingQueryInput
}

export const FIXTURE_PLAN: readonly FixturePlanEntry[] = [
  {
    name: 'austin-tx-sale',
    description: 'homes for sale in Austin, TX',
    query: { kind: 'sale', location: { kind: 'city', city: 'Austin', state: 'TX' }, status: 'Active', limit: 500 }
  },
  {
    name: 'denver-co-rental',
    description: 'long-term rentals in Denver, CO',
    query: { kind: 'rental', location: { kind: 'city', city: 'Denver', state: 'CO' }, status: 'Active', limit: 500 }
  },
  {
    name: 'seattle-wa-sale',
    description: 'homes for sale in Seattle, WA',
    query: { kind: 'sale', location: { kind: 'city', city: 'Seattle', state: 'WA' }, status: 'Active', limit: 500 }
  },
  {
    name: 'boise-id-sale',
    description: 'homes for sale in Boise, ID',
    query: { kind: 'sale', location: { kind: 'city', city: 'Boise', state: 'ID' }, status: 'Active', limit: 500 }
  },
  {
    name: 'marfa-tx-sale',
    description: 'homes and land for sale in Marfa, TX',
    query: { kind: 'sale', location: { kind: 'city', city: 'Marfa', state: 'TX' }, status: 'Active', limit: 500 }
  },
  {
    name: 'mercer-nj-radius-sale',
    description: 'homes for sale within 10 miles of the middle of Hamilton, Lawrence and Ewing townships, Mercer County, NJ',
    query: { kind: 'sale', location: { kind: 'radius', latitude: 40.258, longitude: -74.736, radiusMiles: 10 }, status: 'Active', limit: 500 }
  }
]
