// Enrichment for a search: distances to nearby places and the quiet-street check, in the shape the
// search core reads (EnrichmentData). Two providers behind one interface:
// - OverpassEnrichmentProvider: real OpenStreetMap data through the shared, cached, rate-limited
//   Overpass client (src/enrich). Failures become "unverified", never an error.
// - SyntheticEnrichmentProvider: made-up but stable measurements for the fixtures data mode, so
//   the whole flow runs with no network. Results using it are marked synthetic.
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { EnrichmentData, EnrichmentKey, HomeEnrichment, Listing, PlaceKind } from '../core/index.js'
import { enrichHomes, type EnrichHome, type EnrichmentReport, type OverpassClient } from '../enrich/index.js'

export interface EnrichmentRequest {
  near: ReadonlyArray<{ kind: PlaceKind, maxMiles: number }>
  quietStreet: boolean
}

export const MapDataSourceSchema = z.object({
  name: z.string(),
  attribution: z.string(),
  license: z.string(),
  url: z.string()
}).describe('Credit for the distances, place names and quiet-street checks (OpenStreetMap). Show it with them.')

export interface MeasureOptions {
  /** The MCP request's signal: when the client gives up, map checks stop and come back unverified. */
  signal?: AbortSignal
  /** Check only the first `maxHomes` listings (pass them best first); the rest stay unknown. */
  maxHomes?: number
}

export interface EnrichmentProvider {
  /** True when the measurements are made up (fixtures data mode). */
  readonly synthetic: boolean
  measure(listings: readonly Listing[], request: EnrichmentRequest, options?: MeasureOptions): Promise<EnrichmentData>
}

/**
 * Short, user-facing reason for a criterion that could not be measured. `detail` is the
 * OverpassUnavailableError message, which names the failure in parentheses, e.g. "(capped)".
 */
export function failureReason(detail: string | undefined): string {
  if (detail?.includes('(disabled)')) return 'map lookups are turned off on this server'
  if (detail?.includes('(capped)')) return 'this server\'s map lookup limit was reached; try again later'
  if (detail?.includes('(deadline)')) return 'map checks took too long; try again, or search a smaller area'
  return 'the OpenStreetMap service did not answer; try again later'
}

/** Maps src/enrich's report onto the core's per-home enrichment. Missing values stay unknown. */
export function toEnrichmentData(report: EnrichmentReport): EnrichmentData {
  const homes = new Map<string, HomeEnrichment>()
  const failures: Partial<Record<EnrichmentKey, string>> = {}
  const home = (id: string): HomeEnrichment => {
    let h = homes.get(id)
    if (!h) {
      h = {}
      homes.set(id, h)
    }
    return h
  }
  for (const near of report.near) {
    const kind = near.kind as PlaceKind
    if (near.status === 'unverified') {
      failures[kind] = failureReason(near.detail)
      continue
    }
    for (const [id, r] of Object.entries(near.homes)) {
      if (r.status === 'measured') {
        const h = home(id)
        h.nearest = { ...h.nearest, [kind]: { miles: r.miles, name: r.name } }
      } else if (r.status === 'none_within') {
        const h = home(id)
        h.nearest = { ...h.nearest, [kind]: null }
      }
    }
  }
  const quiet = report.quietStreet
  if (quiet?.status === 'unverified') {
    failures.quiet_street = failureReason(quiet.detail)
  } else if (quiet) {
    for (const [id, r] of Object.entries(quiet.homes)) {
      if (r.status !== 'measured') continue
      home(id).quietStreet = { quiet: r.quiet, roadClass: r.road.roadClass, milesToMajorRoad: r.nearestMajorRoad?.miles ?? null }
    }
  }
  return {
    homes,
    ...(Object.keys(failures).length > 0 ? { failures } : {}),
    ...(report.source ? { source: { ...report.source } } : {})
  }
}

function enrichHome(l: Listing): EnrichHome | undefined {
  if (typeof l.latitude !== 'number' || typeof l.longitude !== 'number') return undefined
  return { id: l.id, lat: l.latitude, lon: l.longitude, ...(l.addressLine1 ? { address: l.addressLine1 } : {}) }
}

export class OverpassEnrichmentProvider implements EnrichmentProvider {
  readonly synthetic = false
  constructor(private readonly client: OverpassClient) {}

  async measure(listings: readonly Listing[], request: EnrichmentRequest, options: MeasureOptions = {}): Promise<EnrichmentData> {
    if (request.near.length === 0 && !request.quietStreet) return { homes: new Map() }
    const homes = listings.map(enrichHome).filter((h): h is EnrichHome => h !== undefined)
    const report = await enrichHomes(this.client, homes, { near: request.near, quietStreet: request.quietStreet }, {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.maxHomes !== undefined ? { maxHomes: options.maxHomes } : {})
    })
    return toEnrichmentData(report)
  }
}

/** A stable number in [0, 1) from a string. */
function unit(seed: string): number {
  return createHash('sha256').update(seed).digest().readUInt32BE(0) / 2 ** 32
}

/**
 * Made-up measurements for fixture listings: the same home always gets the same distances and
 * street verdict, so tests and demos are repeatable. Never used in live mode.
 */
export class SyntheticEnrichmentProvider implements EnrichmentProvider {
  readonly synthetic = true

  async measure(listings: readonly Listing[], request: EnrichmentRequest, options: MeasureOptions = {}): Promise<EnrichmentData> {
    const homes = new Map<string, HomeEnrichment>()
    for (const l of listings.slice(0, options.maxHomes ?? listings.length)) {
      if (typeof l.latitude !== 'number' || typeof l.longitude !== 'number') continue
      const h: HomeEnrichment = {}
      if (request.near.length > 0) {
        const nearest: Partial<Record<PlaceKind, { miles: number, name: null } | null>> = {}
        for (const { kind } of request.near) {
          const u = unit(`${l.id}|${kind}`)
          // About one home in ten has none of this kind within the searched distance.
          nearest[kind] = u > 0.9 ? null : { miles: Math.round((0.05 + u * 2.5) * 100) / 100, name: null }
        }
        h.nearest = nearest
      }
      if (request.quietStreet) {
        const u = unit(`${l.id}|quiet_street`)
        h.quietStreet = u < 0.55
          ? { quiet: true, roadClass: 'residential', milesToMajorRoad: Math.round((0.15 + u) * 100) / 100 }
          : { quiet: false, roadClass: u < 0.8 ? 'secondary' : 'residential', milesToMajorRoad: u < 0.8 ? 0 : 0.05 }
      }
      homes.set(l.id, h)
    }
    return { homes }
  }
}
