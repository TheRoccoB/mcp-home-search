import type { BudgetStatus } from './ledger.js'
import type { ListingQuery, ListingQueryInput } from './query.js'
import type { RentCastListing } from './schema.js'

export type RefusalReason = 'disabled' | 'no-api-key' | 'monthly-cap' | 'daily-cap'

export interface ListingSearchResult {
  query: ListingQuery
  /** Endpoint plus query string: the cache key. */
  queryKey: string
  listings: RentCastListing[]
  /**
   * - `live`: fetched from RentCast just now.
   * - `cache`: a cached response younger than 12 hours.
   * - `stale-cache`: an older cached response, served because no live request was allowed or the
   *   request failed. The caller must say so.
   * - `fixture`: from recorded or synthetic fixtures (tests, evals, local dev).
   * - `none`: nothing available; `refused` or `error` says why.
   */
  source: 'live' | 'cache' | 'stale-cache' | 'fixture' | 'none'
  /** When the data was fetched from RentCast (ISO 8601), or null when there is none. */
  dataAsOf: string | null
  /** True when the response filled the page (`limit` results), so more homes may match. */
  fullPage: boolean
  /** RentCast's X-Total-Count when it was asked for, else null. */
  totalCount: number | null
  /** Why no live request was made, when that applies. */
  refused: { reason: RefusalReason, message: string } | null
  /** Set when a live request was made and failed. */
  error: string | null
  /** Spend-cap usage after this search (null for fixture sources). */
  budget: BudgetStatus | null
}

/** Anything that answers listing queries: the live client or the fixture source. */
export interface ListingSource {
  search(input: ListingQueryInput): Promise<ListingSearchResult>
}
