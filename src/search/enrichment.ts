// Enrichment for a search: distances to nearby places and the quiet-street check, in the shape the
// search core reads (EnrichmentData). Two providers behind one interface:
// - PlacesEnrichmentProvider: real OpenStreetMap (and NCES school) data from the places file on
//   this server's disk (src/enrich/placesDb.ts). No network at all. Without the file, every map
//   criterion is "not verified" with the reason PLACES_NOT_INSTALLED.
// - SyntheticEnrichmentProvider: made-up but stable measurements for the fixtures data mode, so
//   the whole flow runs with no network. Results using it are marked synthetic.
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { EnrichmentData, EnrichmentKey, HomeEnrichment, Listing, PlaceKind } from '../core/index.js'
import { enrichHomes, type EnrichHome, type EnrichmentReport, type PlacesDb } from '../enrich/index.js'

export interface EnrichmentRequest {
  near: ReadonlyArray<{ kind: PlaceKind, maxMiles: number }>
  quietStreet: boolean
}

export const MapDataSourceSchema = z.object({
  name: z.string(),
  attribution: z.string(),
  license: z.string(),
  url: z.string(),
  data_date: z.string().optional().describe('Date of the map data (YYYY-MM-DD).'),
  description: z.string().optional().describe('What the map data is and how old, in one line.')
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

/** Reason given for every map criterion when the places file is not on this server. */
export const PLACES_NOT_INSTALLED = 'place data is not installed on this server'

/** Short, user-facing reason for a criterion no home could be checked for. */
export function failureReason(detail: string | undefined): string {
  return detail ?? 'the map data could not be read'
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

/** Live mode: distances and street checks from the places file, or "not verified" without it. */
export class PlacesEnrichmentProvider implements EnrichmentProvider {
  readonly synthetic = false
  constructor(private readonly db: PlacesDb | null) {}

  async measure(listings: readonly Listing[], request: EnrichmentRequest, options: MeasureOptions = {}): Promise<EnrichmentData> {
    if (request.near.length === 0 && !request.quietStreet) return { homes: new Map() }
    if (!this.db) {
      const failures: Partial<Record<EnrichmentKey, string>> = {}
      for (const { kind } of request.near) failures[kind] = PLACES_NOT_INSTALLED
      if (request.quietStreet) failures.quiet_street = PLACES_NOT_INSTALLED
      return { homes: new Map(), failures }
    }
    const homes = listings.map(enrichHome).filter((h): h is EnrichHome => h !== undefined)
    const report = enrichHomes(this.db, homes, { near: request.near, quietStreet: request.quietStreet }, {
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
