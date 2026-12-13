import {
  hasValidCoordinates,
  haversineMiles,
  pointInRings,
  pointToBBoxMiles,
  pointToPolylinesMiles,
  roundMiles,
  type BBox,
  type LatLon
} from './geo.js'
import { MAX_NEAR_MILES } from '../core/schema.js'
import { PLACE_KIND_INFO, type PlaceKind } from './kinds.js'
import type { PlacesDb } from './placesDb.js'
import {
  ENRICHMENT_UNAVAILABLE,
  type CriterionStatus,
  type EnrichHome,
  type EnrichmentSource,
  type NearbyCriterionResult,
  type NearbyHomeResult
} from './types.js'

// "Near a park" and the like: the nearest place of a kind to each home, from the places file on
// this server's disk (src/enrich/placesDb.ts). Distances are straight-line, to the place itself:
// 0 inside a park's or school's grounds, else to its outline; to the point for places mapped as one.

/**
 * Distances searched are clamped to this range, in miles. The top is the largest distance a search
 * may ask for, so a home is never marked as failing a distance that was not measured.
 */
export const MIN_SEARCH_MILES = 0.25
export const MAX_SEARCH_MILES = MAX_NEAR_MILES
/** The search grows through these radii (miles) up to the distance searched, stopping at a hit. */
export const SEARCH_STEPS_MILES = [0.25, 0.5, 1, 2, 5, 10] as const

/** Reason for homes not reached because the caller gave up (or the time ran out). */
export const NOT_CHECKED_IN_TIME = 'map checks took too long; try again, or search a smaller area'

export interface Place extends LatLon {
  name: string | null
  /** For ways and relations: their outline as polylines, so distance is to the place itself. */
  outline?: LatLon[][]
  /** True when the outline forms closed rings, so a point can be inside (0 mi). */
  area?: boolean
  /** The outline's bounding box: only a cheap pre-filter, never the distance itself. */
  box?: BBox
}

/** Straight-line miles from a home to a place: 0 inside an area, else to its outline. */
export function distanceToPlaceMiles(home: LatLon, place: Place): number {
  if (!place.outline) return haversineMiles(home, place)
  const outsideBox = place.box ? pointToBBoxMiles(home, place.box) > 0 : false
  if (place.area && !outsideBox && pointInRings(home, place.outline)) return 0
  return pointToPolylinesMiles(home, place.outline)
}

/** The nearest place to a home, or undefined when there are none. */
export function nearestPlace(home: LatLon, places: readonly Place[]): { place: Place, miles: number } | undefined {
  let best: { place: Place, miles: number } | undefined
  for (const place of places) {
    // The box is never farther than the place itself: skip places that cannot beat the best.
    if (best && place.box && pointToBBoxMiles(home, place.box) >= best.miles) continue
    const miles = distanceToPlaceMiles(home, place)
    if (!best || miles < best.miles) best = { place, miles }
  }
  return best
}

export function searchMilesFor(maxMiles: number): number {
  if (!Number.isFinite(maxMiles)) return MAX_SEARCH_MILES
  return Math.min(MAX_SEARCH_MILES, Math.max(MIN_SEARCH_MILES, maxMiles))
}

export function statusOf(homes: Record<string, { status: string }>): CriterionStatus {
  const values = Object.values(homes)
  const unavailable = values.filter(h => h.status === 'unavailable').length
  if (values.length > 0 && unavailable === values.length) return 'unverified'
  return unavailable > 0 ? 'partial' : 'measured'
}

/**
 * The nearest place of a kind within `searchedMiles` of a point, or undefined. Looks in growing
 * circles: a place found within the current radius is the true nearest, since anything nearer
 * would have been in the same lookup. Dense kinds (bus stops) stay cheap that way.
 */
export function nearestStoredPlace(db: PlacesDb, home: LatLon, kind: PlaceKind, searchedMiles: number): { place: Place, miles: number } | undefined {
  const steps = [...SEARCH_STEPS_MILES.filter(r => r < searchedMiles), searchedMiles]
  for (const radius of steps) {
    const places: Place[] = db.placesNear(home, kind, radius).map(p => ({
      lat: p.lat,
      lon: p.lon,
      name: p.name,
      ...(p.parts ? { outline: p.parts, area: p.area, box: p.box } : {})
    }))
    const nearest = nearestPlace(home, places)
    if (nearest && nearest.miles <= radius) return nearest
  }
  return undefined
}

/** Measures one "near <kind>" criterion for every home from the places file. */
export function measureNearby(
  db: PlacesDb,
  homes: readonly EnrichHome[],
  kind: PlaceKind,
  maxMiles: number,
  source: EnrichmentSource,
  options: { signal?: AbortSignal } = {}
): NearbyCriterionResult {
  const searchedMiles = searchMilesFor(maxMiles)
  const results: Record<string, NearbyHomeResult> = {}
  for (const home of homes) {
    if (options.signal?.aborted) {
      results[home.id] = { status: 'unavailable', reason: NOT_CHECKED_IN_TIME }
    } else if (!hasValidCoordinates(home)) {
      results[home.id] = { status: 'unavailable', reason: 'the listing has no coordinates' }
    } else if (!db.coversKind(home, kind)) {
      results[home.id] = { status: 'unavailable', reason: db.outsideReason() }
    } else {
      const nearest = nearestStoredPlace(db, home, kind, searchedMiles)
      results[home.id] = nearest
        ? { status: 'measured', miles: roundMiles(nearest.miles), name: nearest.place.name, meets: nearest.miles <= maxMiles }
        : { status: 'none_within', searchedMiles, meets: false }
    }
  }
  const status = statusOf(results)
  const out: NearbyCriterionResult = {
    criterion: 'near',
    kind,
    label: PLACE_KIND_INFO[kind].label,
    maxMiles,
    searchedMiles,
    status,
    matching: Object.values(results).filter(r => r.status === 'measured' && r.meets).length,
    homes: results,
    source
  }
  if (status === 'unverified') {
    out.reason = ENRICHMENT_UNAVAILABLE
    out.detail = firstReason(results)
  }
  return out
}

/** The reason the first unavailable home gives, for an unverified criterion. */
export function firstReason(homes: Record<string, { status: string, reason?: string }>): string | undefined {
  return Object.values(homes).find(h => h.status === 'unavailable')?.reason
}
