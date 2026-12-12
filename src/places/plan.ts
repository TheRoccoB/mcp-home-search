// Plan the listing searches for one or more towns. Towns close enough to share one circle of
// sensible size get a single radius search (one paid request), and the results are then kept only
// when a home lies near one of the named towns. Towns far apart get their own searches, at most
// three in all; any town beyond that is reported as skipped, never silently dropped.

import { placeLabel, type Place } from './gazetteer.js'
import { boundingBoxCenter, haversineMiles, type LatLon } from './geo.js'

export interface TownArea {
  place: Place
  label: string
  center: LatLon
  /** Homes within this many miles of the town's centre count as "in or near" the town. */
  radiusMiles: number
}

export interface SearchArea {
  center: LatLon
  /** Radius for the listing search: covers every town's own radius. */
  radiusMiles: number
  towns: TownArea[]
}

export interface TownSearchPlan {
  /** `single_radius`: every town in one search. `per_area`: one search per group of nearby towns. */
  strategy: 'single_radius' | 'per_area'
  searches: SearchArea[]
  /** Towns left out because the plan already has `maxSearches` searches. */
  skipped: TownArea[]
  notes: string[]
}

export interface PlanOptions {
  /** Largest radius one search may use to cover several towns. Default 25, at most 100 miles. */
  maxSearchRadiusMiles?: number
  /** Most searches (paid requests) one plan may make: a whole number from 1 to 3. Default 3. */
  maxSearches?: number
}

export const DEFAULT_MAX_SEARCH_RADIUS_MILES = 25
export const DEFAULT_MAX_SEARCHES = 3
/** RentCast's largest search radius. No planned search is ever wider. */
export const MAX_SEARCH_RADIUS_MILES = 100
/** Most towns one plan takes. The grouping is roughly cubic in the number of towns. */
export const MAX_TOWNS = 10
const MIN_TOWN_RADIUS_MILES = 2
const MAX_TOWN_RADIUS_MILES = 15

/**
 * How far from a town's centre a home still counts as in or near it: the radius of a circle with
 * the town's land area, plus a mile, kept between 2 and 15 miles.
 */
export function townRadiusMiles(place: Pick<Place, 'landSqMi'>): number {
  const r = Math.sqrt(Math.max(0, place.landSqMi) / Math.PI) + 1
  return Math.min(MAX_TOWN_RADIUS_MILES, Math.max(MIN_TOWN_RADIUS_MILES, round1(r)))
}

export function townArea(place: Place): TownArea {
  return { place, label: placeLabel(place), center: { lat: place.lat, lon: place.lon }, radiusMiles: townRadiusMiles(place) }
}

function round1(n: number): number {
  return Math.ceil(n * 10) / 10
}

function circleFor(towns: TownArea[]): SearchArea {
  const center = boundingBoxCenter(towns.map(t => t.center))
  const radius = Math.max(...towns.map(t => haversineMiles(center, t.center) + t.radiusMiles))
  return { center: { lat: round5(center.lat), lon: round5(center.lon) }, radiusMiles: round1(radius), towns }
}

function round5(n: number): number {
  return Math.round(n * 1e5) / 1e5
}

/**
 * Group towns into as few searches as possible. Starts with one group per town and repeatedly
 * merges the pair whose combined circle is smallest, while that circle stays within
 * `maxSearchRadiusMiles`. Groups keep the order in which their first town was named.
 */
export function planTownSearches(places: readonly Place[], options: PlanOptions = {}): TownSearchPlan {
  const { maxRadius, maxSearches } = clampLimits(options)
  if (places.length === 0) throw new Error('planTownSearches needs at least one town')
  const uniqueIds = new Set(places.map(p => p.id))
  if (uniqueIds.size > MAX_TOWNS) throw new RangeError(`planTownSearches takes at most ${MAX_TOWNS} towns`)
  const unique = places.filter((p, i) => places.findIndex(q => q.id === p.id) === i)

  let groups: TownArea[][] = unique.map(p => [townArea(p)])
  for (;;) {
    let best: { i: number, j: number, radius: number } | undefined
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        const radius = circleFor([...(groups[i] ?? []), ...(groups[j] ?? [])]).radiusMiles
        if (radius <= maxRadius && (!best || radius < best.radius)) best = { i, j, radius }
      }
    }
    if (!best) break
    const { i, j } = best
    groups = groups.map((g, k) => k === i ? [...g, ...(groups[j] ?? [])] : g).filter((_, k) => k !== j)
  }

  const notes: string[] = []
  // A single town larger than the radius limit still gets its own search.
  const searches = groups.slice(0, maxSearches).map(circleFor)
  // Cannot trigger: one town's radius is at most 15 miles and a merged circle at most maxRadius.
  if (searches.some(s => s.radiusMiles > MAX_SEARCH_RADIUS_MILES)) throw new Error('planned search radius over 100 miles')
  const skipped = groups.slice(maxSearches).flat()
  if (skipped.length > 0) {
    notes.push(`Searched ${maxSearches} areas at most; left out: ${skipped.map(t => t.label).join('; ')}.`)
  }
  if (searches.length > 1) {
    notes.push(`The towns are too far apart for one search of up to ${maxRadius} miles, so ${searches.length} searches are needed.`)
  }
  return { strategy: searches.length === 1 ? 'single_radius' : 'per_area', searches, skipped, notes }
}

/**
 * The limits are this planner's cost guard, so callers cannot widen them: searches are a whole
 * number from 1 to 3 (3 when not a finite number) and the radius is above 0 and at most 100 miles
 * (25 when not a positive finite number).
 */
function clampLimits(options: PlanOptions): { maxRadius: number, maxSearches: number } {
  const s = options.maxSearches
  const maxSearches = s !== undefined && Number.isFinite(s)
    ? Math.min(DEFAULT_MAX_SEARCHES, Math.max(1, Math.floor(s)))
    : DEFAULT_MAX_SEARCHES
  const r = options.maxSearchRadiusMiles
  const maxRadius = r !== undefined && Number.isFinite(r) && r > 0
    ? Math.min(MAX_SEARCH_RADIUS_MILES, r)
    : DEFAULT_MAX_SEARCH_RADIUS_MILES
  return { maxRadius, maxSearches }
}

export interface TownMatch {
  town: TownArea
  distanceMiles: number
}

/** The nearest named town whose radius contains the point, or undefined when the home is in none. */
export function nearestNamedTown(point: LatLon, towns: readonly TownArea[]): TownMatch | undefined {
  let best: TownMatch | undefined
  for (const town of towns) {
    const d = haversineMiles(point, town.center)
    if (d <= town.radiusMiles && (!best || d < best.distanceMiles)) {
      best = { town, distanceMiles: Math.round(d * 10) / 10 }
    }
  }
  return best
}
