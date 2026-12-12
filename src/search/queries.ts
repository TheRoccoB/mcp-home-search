// Builds the listing-source queries for a search. The query to RentCast carries only what decides
// which listings exist to look at: the location, sale or rental, the status (always Active) and the
// price range (up to the stretch ceiling when there is one). Every other hard filter runs on this
// server, one at a time, so the funnel can show how many homes each one removed. Broad queries
// also repeat more often, so the response cache answers more of them.
//
// RentCast returns at most 500 listings per request and bills every page, so there is no
// pagination: a response that fills the page is reported as such (see `summarizeSources`).
// Preferences (nice_to_have) are never sent: they rank homes and must not remove any.
import { effectivePriceRange, type HardCriterionId, type NormalizedCriteria, type NumericRange } from '../core/index.js'
import { RENTCAST_MAX_LIMIT, type ListingLocation, type ListingQueryInput } from '../rentcast/index.js'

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
  const filters: Omit<ListingQueryInput, 'kind' | 'location'> = { status: 'Active', limit: RENTCAST_MAX_LIMIT }

  const price = range(effectivePriceRange(criteria))
  if (price) {
    filters.price = price
    remote.add('price')
  }

  return {
    queries: locations.map(location => ({ kind, location, ...filters })),
    remoteCriteria: remote
  }
}
