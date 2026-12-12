import {
  bboxAreaDegrees,
  bboxOf,
  hasValidCoordinates,
  haversineMiles,
  isValidLatLon,
  padBBox,
  pointToBBoxMiles,
  roundMiles,
  type BBox,
  type LatLon
} from './geo.js'
import { PLACE_KIND_INFO, type PlaceKind } from './kinds.js'
import { OverpassUnavailableError, type OverpassClient, type OverpassElement } from './overpass.js'
import { placesQuery } from './queries.js'
import {
  ENRICHMENT_UNAVAILABLE,
  type CriterionStatus,
  type EnrichHome,
  type NearbyCriterionResult,
  type NearbyHomeResult
} from './types.js'

// "Near a park" and the like: one Overpass query per search area per kind of place, then the
// distance from each home to the nearest one, computed locally.

/** Distances searched are clamped to this range, in miles. */
export const MIN_SEARCH_MILES = 0.25
export const MAX_SEARCH_MILES = 5

/** Largest box sent to Overpass in one query, in square degrees (about 35 by 30 miles). */
export const MAX_AREA_SQ_DEGREES = 0.25
/** ... and no side longer than this, in degrees, so a long thin spread is split too. */
export const MAX_AREA_SIDE_DEGREES = 0.6
/** When the homes spread wider than that, they are grouped into grid cells this size. */
export const CELL_DEGREES = 0.25
/** At most this many areas (queries) per kind; homes in further cells stay unchecked. */
export const MAX_AREAS_PER_KIND = 4

export interface Place extends LatLon {
  name: string | null
  /** For ways and relations: their bounding box, so distance is to the edge, not the middle. */
  box?: BBox
}

export interface SearchArea {
  box: BBox
  homes: Array<EnrichHome & LatLon>
}

/** Turns Overpass elements into places with a position (dropping any without one). */
export function placesFromElements(elements: readonly OverpassElement[]): Place[] {
  const places: Place[] = []
  for (const el of elements) {
    const name = el.tags?.name ?? null
    if (el.bounds) {
      const box = { south: el.bounds.minlat, west: el.bounds.minlon, north: el.bounds.maxlat, east: el.bounds.maxlon }
      places.push({ lat: (box.south + box.north) / 2, lon: (box.west + box.east) / 2, name, box })
    } else if (el.center && isValidLatLon(el.center)) {
      places.push({ lat: el.center.lat, lon: el.center.lon, name })
    } else if (isValidLatLon(el)) {
      places.push({ lat: el.lat, lon: el.lon, name })
    }
  }
  return places
}

export function distanceToPlaceMiles(home: LatLon, place: Place): number {
  return place.box ? pointToBBoxMiles(home, place.box) : haversineMiles(home, place)
}

/** The nearest place to a home, or undefined when there are none. */
export function nearestPlace(home: LatLon, places: readonly Place[]): { place: Place, miles: number } | undefined {
  let best: { place: Place, miles: number } | undefined
  for (const place of places) {
    const miles = distanceToPlaceMiles(home, place)
    if (!best || miles < best.miles) best = { place, miles }
  }
  return best
}

export function searchMilesFor(maxMiles: number): number {
  if (!Number.isFinite(maxMiles)) return MAX_SEARCH_MILES
  return Math.min(MAX_SEARCH_MILES, Math.max(MIN_SEARCH_MILES, maxMiles))
}

/**
 * Splits homes into the areas to query: one box around all of them when it is small enough,
 * otherwise one per grid cell, busiest cells first. Homes left over are returned separately.
 */
export function planAreas(
  homes: ReadonlyArray<EnrichHome & LatLon>,
  padMiles: number
): { areas: SearchArea[], leftOver: Array<EnrichHome & LatLon> } {
  if (homes.length === 0) return { areas: [], leftOver: [] }
  const whole = padBBox(bboxOf(homes)!, padMiles)
  const small = bboxAreaDegrees(whole) <= MAX_AREA_SQ_DEGREES
    && whole.north - whole.south <= MAX_AREA_SIDE_DEGREES
    && whole.east - whole.west <= MAX_AREA_SIDE_DEGREES
  if (small) {
    return { areas: [{ box: whole, homes: [...homes] }], leftOver: [] }
  }
  const cells = new Map<string, Array<EnrichHome & LatLon>>()
  for (const home of homes) {
    const key = `${Math.floor(home.lat / CELL_DEGREES)}:${Math.floor(home.lon / CELL_DEGREES)}`
    const list = cells.get(key)
    if (list) list.push(home)
    else cells.set(key, [home])
  }
  const ordered = [...cells.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
  const areas = ordered
    .slice(0, MAX_AREAS_PER_KIND)
    .map(([, list]) => ({ box: padBBox(bboxOf(list)!, padMiles), homes: list }))
  const leftOver = ordered.slice(MAX_AREAS_PER_KIND).flatMap(([, list]) => list)
  return { areas, leftOver }
}

export function statusOf(homes: Record<string, { status: string }>): CriterionStatus {
  const values = Object.values(homes)
  const unavailable = values.filter(h => h.status === 'unavailable').length
  if (values.length > 0 && unavailable === values.length) return 'unverified'
  return unavailable > 0 ? 'partial' : 'measured'
}

/** Measures one "near <kind>" criterion for every home. Never throws for Overpass failures. */
export async function measureNearby(
  client: OverpassClient,
  homes: readonly EnrichHome[],
  kind: PlaceKind,
  maxMiles: number
): Promise<NearbyCriterionResult> {
  const searchedMiles = searchMilesFor(maxMiles)
  const results: Record<string, NearbyHomeResult> = {}
  const located: Array<EnrichHome & LatLon> = []
  for (const home of homes) {
    if (hasValidCoordinates(home)) located.push(home)
    else results[home.id] = { status: 'unavailable', reason: 'the listing has no coordinates' }
  }

  const { areas, leftOver } = planAreas(located, searchedMiles)
  for (const home of leftOver) {
    results[home.id] = { status: 'unavailable', reason: 'the homes are spread over too large an area to check' }
  }

  let queries = 0
  let allFromCache = true
  const failures: string[] = []
  for (const area of areas) {
    let places: Place[]
    queries++
    try {
      const result = await client.query(placesQuery(kind, area.box))
      allFromCache &&= result.fromCache
      places = placesFromElements(result.elements)
    } catch (error) {
      if (!(error instanceof OverpassUnavailableError)) console.error('[enrich] unexpected error', error)
      failures.push(error instanceof Error ? error.message : String(error))
      for (const home of area.homes) results[home.id] = { status: 'unavailable', reason: ENRICHMENT_UNAVAILABLE }
      continue
    }
    for (const home of area.homes) {
      const nearest = nearestPlace(home, places)
      // A place farther than the padding might not be the nearest: one outside the box could be
      // closer. Within the padding the answer is exact, so only report those.
      if (!nearest || nearest.miles > searchedMiles) {
        results[home.id] = { status: 'none_within', searchedMiles, meets: false }
      } else {
        results[home.id] = {
          status: 'measured',
          miles: roundMiles(nearest.miles),
          name: nearest.place.name,
          meets: nearest.miles <= maxMiles
        }
      }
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
    queries,
    fromCache: queries > 0 && failures.length === 0 && allFromCache
  }
  if (status === 'unverified') out.reason = ENRICHMENT_UNAVAILABLE
  if (failures.length > 0) out.detail = failures[0]
  return out
}
