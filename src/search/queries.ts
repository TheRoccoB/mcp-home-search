// Builds the listing-source queries for a search: every hard filter RentCast supports is pushed to
// its side, and the set of filters actually sent is returned so the funnel can say where each ran.
// Preferences (nice_to_have) are never sent: they rank homes and must not remove any.
import { effectivePriceRange, type HardCriterionId, type NormalizedCriteria, type NumericRange } from '../core/index.js'
import { RENTAL_PROPERTY_TYPES, RENTCAST_MAX_LIMIT, type ListingLocation, type ListingQueryInput } from '../rentcast/index.js'

export interface PlannedQueries {
  queries: ListingQueryInput[]
  /** Hard filters sent to the listings source. The rest run locally. */
  remoteCriteria: Set<HardCriterionId>
}

function range(r: NumericRange | undefined): { min?: number, max?: number } | undefined {
  if (!r) return undefined
  const out: { min?: number, max?: number } = {}
  if (r.min !== undefined) out.min = r.min
  if (r.max !== undefined) out.max = r.max
  return Object.keys(out).length > 0 ? out : undefined
}

export function buildListingQueries(criteria: NormalizedCriteria, locations: readonly ListingLocation[]): PlannedQueries {
  const kind = criteria.listing_type === 'sale' ? 'sale' : 'rental'
  const remote = new Set<HardCriterionId>(['location'])
  const filters: Omit<ListingQueryInput, 'kind' | 'location'> = { limit: RENTCAST_MAX_LIMIT }

  if (criteria.property_types) {
    // Long-term rentals have no "Land" type. Send the rest; the local check still uses the full list.
    const types = kind === 'rental'
      ? criteria.property_types.filter(t => (RENTAL_PROPERTY_TYPES as readonly string[]).includes(t))
      : [...criteria.property_types]
    if (types.length > 0) {
      filters.propertyTypes = types
      remote.add('property_types')
    }
  }

  const price = range(effectivePriceRange(criteria))
  if (price) {
    filters.price = price
    remote.add('price')
  }
  const simple = [
    ['bedrooms', 'bedrooms'],
    ['bathrooms', 'bathrooms'],
    ['square_feet', 'squareFootage'],
    ['lot_size', 'lotSize'],
    ['year_built', 'yearBuilt']
  ] as const
  for (const [ours, theirs] of simple) {
    const r = range(criteria[ours])
    if (r) {
      filters[theirs] = r
      remote.add(ours)
    }
  }

  // RentCast's daysOld takes whole days from 1 up; a bound of 0 adds nothing and is left local.
  const dom = criteria.days_on_market
  if (dom) {
    const min = dom.min !== undefined && dom.min >= 1 ? Math.floor(dom.min) : undefined
    const max = dom.max !== undefined && dom.max >= 1 ? Math.floor(dom.max) : undefined
    if (max !== undefined || (min !== undefined && dom.max === undefined)) {
      filters.daysOld = { ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) }
      remote.add('days_on_market')
    }
  }

  return {
    queries: locations.map(location => ({ kind, location, ...filters })),
    remoteCriteria: remote
  }
}
