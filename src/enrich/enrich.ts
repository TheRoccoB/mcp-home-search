import type { PlaceKind } from './kinds.js'
import { measureNearby, statusOf } from './nearby.js'
import type { PlacesDb, PlacesMeta } from './placesDb.js'
import { measureQuietStreet } from './quietStreet.js'
import {
  ENRICHMENT_UNAVAILABLE,
  OSM_SOURCE,
  type EnrichHome,
  type EnrichmentSource,
  type NearbyCriterionResult,
  type QuietCriterionResult
} from './types.js'

export interface EnrichmentRequest {
  /** "Near a park within 1 mile" and so on. Repeated kinds are measured once (largest distance). */
  near?: ReadonlyArray<{ kind: PlaceKind, maxMiles: number }>
  quietStreet?: boolean
}

export interface EnrichmentOptions {
  /** The caller's own signal (the MCP request's): when it aborts, homes not reached come back unverified. */
  signal?: AbortSignal
  /**
   * Check only the first `maxHomes` homes, in the order given (pass them best first); the rest are
   * reported as not checked. Default: all of them.
   */
  maxHomes?: number
}

export interface EnrichmentReport {
  near: NearbyCriterionResult[]
  quietStreet?: QuietCriterionResult
  /** Attribution and age of the data: OpenStreetMap contributors, ODbL. Show it with the results. */
  source?: EnrichmentSource
}

/** Credit and age of a places file's data, for every result built from it. */
export function sourceFor(meta: PlacesMeta): EnrichmentSource {
  const date = meta.osmDataDate
  const area = meta.coverage ? `, ${meta.coverage === 'the US' ? 'whole US' : `${meta.coverage} only`}` : ''
  const schools = meta.schoolsNationwide ? '; schools nationwide from NCES (US Department of Education, public domain)' : ''
  return {
    ...OSM_SOURCE,
    ...(date ? { data_date: date } : {}),
    description: `${date ? `OpenStreetMap data from ${date}` : 'OpenStreetMap data (date unknown)'}${area}${schools}. Straight-line distances.`
  }
}

/**
 * Measures every enrichment criterion for the given homes from the places file. Never throws for
 * a home it cannot check: that home is "unavailable" with the reason, and a criterion no home
 * could be checked for is "unverified" (reason ENRICHMENT_UNAVAILABLE, `detail` saying why).
 * Pass only homes that survived the hard filters.
 */
export function enrichHomes(
  db: PlacesDb,
  homes: readonly EnrichHome[],
  request: EnrichmentRequest,
  options: EnrichmentOptions = {}
): EnrichmentReport {
  const byKind = new Map<PlaceKind, number>()
  for (const { kind, maxMiles } of request.near ?? []) {
    byKind.set(kind, Math.max(byKind.get(kind) ?? 0, maxMiles))
  }
  const maxHomes = options.maxHomes ?? Infinity
  const checked = homes.slice(0, Math.max(0, maxHomes))
  const skipped = homes.slice(checked.length)
  const source = sourceFor(db.meta)
  const signal = options.signal ? { signal: options.signal } : {}

  const near: NearbyCriterionResult[] = []
  for (const [kind, maxMiles] of byKind) {
    near.push(withSkipped(measureNearby(db, checked, kind, maxMiles, source, signal), skipped, maxHomes))
  }
  const quietStreet = request.quietStreet
    ? withSkipped(measureQuietStreet(db, checked, source, signal), skipped, maxHomes)
    : undefined
  return quietStreet ? { near, quietStreet, source } : { near, source }
}

/** Adds the homes left out by maxHomes to a criterion, as not checked. */
function withSkipped<T extends NearbyCriterionResult | QuietCriterionResult>(
  result: T,
  skipped: readonly EnrichHome[],
  maxHomes: number
): T {
  if (skipped.length === 0) return result
  const homes: Record<string, unknown> = { ...result.homes }
  for (const home of skipped) {
    homes[home.id] = { status: 'unavailable', reason: `not checked: only the first ${maxHomes} homes are checked` }
  }
  const out = { ...result, homes } as T
  out.status = statusOf(out.homes)
  if (out.status === 'unverified') out.reason = ENRICHMENT_UNAVAILABLE
  return out
}
