import { SearchRequestBudget } from './budget.js'
import type { PlaceKind } from './kinds.js'
import { measureNearby, statusOf } from './nearby.js'
import type { OverpassClient } from './overpass.js'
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
  /**
   * The caller's own signal (for example the MCP request's): when it aborts, enrichment stops and
   * what is not finished comes back unverified.
   */
  signal?: AbortSignal
  /** Time allowed for this whole call, in ms. Default: the client's searchTimeoutMs (12 s). */
  timeoutMs?: number
  /** Overpass requests this call may send (cache hits are free). Default: the client's maxRequestsPerSearch. */
  maxRequests?: number
  /**
   * Check only the first `maxHomes` homes, in the order given (pass them best first); the rest are
   * reported as not checked. Default: all of them.
   */
  maxHomes?: number
}

export interface EnrichmentReport {
  near: NearbyCriterionResult[]
  quietStreet?: QuietCriterionResult
  /** Overpass queries attempted for this search (sent or answered from the cache). */
  queries: number
  /**
   * True when the time allowed ran out (or the caller gave up) before every criterion finished.
   * Always set by enrichHomes (as is `source`); optional only so hand-built reports type-check.
   */
  timedOut?: boolean
  /** Attribution for the data: OpenStreetMap contributors, ODbL. Show it with the results. */
  source?: EnrichmentSource
}

/**
 * Measures every enrichment criterion for the given homes. Never throws because OpenStreetMap is
 * down, slow, capped or out of time: a criterion that could not be checked comes back with status
 * "unverified" and reason ENRICHMENT_UNAVAILABLE ("enrichment unavailable"), and the search goes on
 * without it. Pass only homes that survived the hard filters.
 */
export async function enrichHomes(
  client: OverpassClient,
  homes: readonly EnrichHome[],
  request: EnrichmentRequest,
  options: EnrichmentOptions = {}
): Promise<EnrichmentReport> {
  const byKind = new Map<PlaceKind, number>()
  for (const { kind, maxMiles } of request.near ?? []) {
    byKind.set(kind, Math.max(byKind.get(kind) ?? 0, maxMiles))
  }

  const maxHomes = options.maxHomes ?? Infinity
  const checked = homes.slice(0, Math.max(0, maxHomes))
  const skipped = homes.slice(checked.length)

  // One deadline for the whole call; the caller's own signal ends it early too.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? client.limits.searchTimeoutMs)
  const onCallerAbort = () => controller.abort()
  if (options.signal?.aborted) controller.abort()
  else options.signal?.addEventListener('abort', onCallerAbort, { once: true })
  const queryOptions = {
    signal: controller.signal,
    budget: new SearchRequestBudget(options.maxRequests ?? client.limits.maxRequestsPerSearch)
  }

  try {
    const near: NearbyCriterionResult[] = []
    // One kind at a time: the client runs one request at a time anyway.
    for (const [kind, maxMiles] of byKind) {
      near.push(withSkipped(await measureNearby(client, checked, kind, maxMiles, queryOptions), skipped, maxHomes))
    }
    const quietStreet = request.quietStreet
      ? withSkipped(await measureQuietStreet(client, checked, queryOptions), skipped, maxHomes)
      : undefined
    const queries = near.reduce((n, r) => n + r.queries, 0) + (quietStreet?.queries ?? 0)
    const timedOut = controller.signal.aborted
    return quietStreet
      ? { near, quietStreet, queries, timedOut, source: OSM_SOURCE }
      : { near, queries, timedOut, source: OSM_SOURCE }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onCallerAbort)
  }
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
