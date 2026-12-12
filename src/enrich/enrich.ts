import type { PlaceKind } from './kinds.js'
import { measureNearby } from './nearby.js'
import type { OverpassClient } from './overpass.js'
import { measureQuietStreet } from './quietStreet.js'
import type { EnrichHome, NearbyCriterionResult, QuietCriterionResult } from './types.js'

export interface EnrichmentRequest {
  /** "Near a park within 1 mile" and so on. Repeated kinds are measured once (largest distance). */
  near?: ReadonlyArray<{ kind: PlaceKind, maxMiles: number }>
  quietStreet?: boolean
}

export interface EnrichmentReport {
  near: NearbyCriterionResult[]
  quietStreet?: QuietCriterionResult
  /** Overpass requests made or answered from the cache for this search. */
  queries: number
}

/**
 * Measures every enrichment criterion for the given homes. Never throws because OpenStreetMap is
 * down or slow: a criterion that could not be checked comes back with status "unverified" and
 * reason ENRICHMENT_UNAVAILABLE ("enrichment unavailable"), and the search goes on without it.
 */
export async function enrichHomes(
  client: OverpassClient,
  homes: readonly EnrichHome[],
  request: EnrichmentRequest
): Promise<EnrichmentReport> {
  const byKind = new Map<PlaceKind, number>()
  for (const { kind, maxMiles } of request.near ?? []) {
    byKind.set(kind, Math.max(byKind.get(kind) ?? 0, maxMiles))
  }
  const near: NearbyCriterionResult[] = []
  // One kind at a time: the client runs one request at a time anyway.
  for (const [kind, maxMiles] of byKind) near.push(await measureNearby(client, homes, kind, maxMiles))
  const quietStreet = request.quietStreet ? await measureQuietStreet(client, homes) : undefined
  const queries = near.reduce((n, r) => n + r.queries, 0) + (quietStreet?.queries ?? 0)
  return quietStreet ? { near, quietStreet, queries } : { near, queries }
}
