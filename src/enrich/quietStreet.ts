import { hasValidCoordinates, pointToPolylineMiles, roundMiles, type LatLon } from './geo.js'
import { NOT_CHECKED_IN_TIME, OUTSIDE_COVERAGE, firstReason, statusOf } from './nearby.js'
import type { PlacesDb } from './placesDb.js'
import {
  ENRICHMENT_UNAVAILABLE,
  type EnrichHome,
  type EnrichmentSource,
  type QuietCriterionResult,
  type QuietHomeResult,
  type RoadInfo
} from './types.js'

// "Quiet street", from OpenStreetMap road data. A home is quiet when:
//   1. the road it is on is a residential street, a living street or an unclassified minor road,
//   2. no primary or secondary road (or their ramps) is within QUIET_MIN_MAJOR_MILES, and
//   3. no motorway or trunk road (or their ramps) is within QUIET_MIN_HIGHWAY_MILES.
// The road a home is on is the nearby road whose name matches the listing's street, or failing
// that the nearest road. Distances are straight-line from the listing's coordinates. Only the
// home's own road (the same OpenStreetMap way) is left out of the major-road check: an unnamed
// ramp, or a major road sharing the street's name (a frontage road), still counts.
//
// The roads come from the places file's roads table (every OpenStreetMap way with one of
// HOME_ROAD_CLASSES), looked up around each home on this server's disk.

/** Road classes a house can front onto (service roads and paths are left out: driveways). */
export const HOME_ROAD_CLASSES = [
  'motorway',
  'motorway_link',
  'trunk',
  'trunk_link',
  'primary',
  'primary_link',
  'secondary',
  'secondary_link',
  'tertiary',
  'tertiary_link',
  'unclassified',
  'residential',
  'living_street',
  'road'
] as const

/** Busy roads: their distance from the home decides whether the street counts as quiet. */
export const MAJOR_ROAD_CLASSES = [
  'motorway',
  'motorway_link',
  'trunk',
  'trunk_link',
  'primary',
  'primary_link',
  'secondary',
  'secondary_link'
] as const

/** How far from the home to look for the road it is on, in meters. */
export const HOME_ROAD_RADIUS_M = 100
/** How far from the home to look for major roads, in meters (just over a quarter mile). */
export const MAJOR_ROAD_RADIUS_M = 410

export const QUIET_ROAD_CLASSES = ['residential', 'living_street', 'unclassified'] as const
export const QUIET_MIN_MAJOR_MILES = 0.1
export const QUIET_MIN_HIGHWAY_MILES = 0.25
/** Roads looked up around each home: anything within this distance, in miles (covers both radii). */
export const HOME_ROADS_KEEP_MILES = 0.3
/** At most this many homes are checked per search; the rest are reported as unavailable. */
export const MAX_QUIET_HOMES = 300

const HIGHWAY_CLASSES = new Set(['motorway', 'motorway_link', 'trunk', 'trunk_link'])
const MAJOR = new Set<string>(MAJOR_ROAD_CLASSES)
const HOME_ROADS = new Set<string>(HOME_ROAD_CLASSES)
const QUIET = new Set<string>(QUIET_ROAD_CLASSES)

export interface Road {
  /** OpenStreetMap way id. */
  id: number
  name: string | null
  roadClass: string
  line: LatLon[]
}

const SUFFIXES: Record<string, string> = {
  street: 'st',
  avenue: 'ave',
  av: 'ave',
  road: 'rd',
  drive: 'dr',
  lane: 'ln',
  court: 'ct',
  boulevard: 'blvd',
  place: 'pl',
  terrace: 'ter',
  circle: 'cir',
  parkway: 'pkwy',
  highway: 'hwy',
  trail: 'trl',
  way: 'way',
  square: 'sq',
  crossing: 'xing',
  point: 'pt',
  cove: 'cv',
  loop: 'loop',
  run: 'run',
  path: 'path',
  pike: 'pike',
  alley: 'aly',
  expressway: 'expy',
  freeway: 'fwy'
}
const DIRECTIONS: Record<string, string> = {
  north: 'n',
  south: 's',
  east: 'e',
  west: 'w',
  northeast: 'ne',
  northwest: 'nw',
  southeast: 'se',
  southwest: 'sw'
}

/** Canonical form of a street name: lower case, abbreviated suffixes and directions. */
export function normalizeStreetName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[.,']/g, ' ')
    .split(/\s+/)
    .filter(word => word.length > 0)
    .map(word => SUFFIXES[word] ?? DIRECTIONS[word] ?? word)
    .join(' ')
}

/** The street name in an address line: "1204 W Oak St, Unit 3" gives "w oak st". */
export function streetFromAddress(address: string | undefined): string | undefined {
  if (!address) return undefined
  let line = address.split(',')[0] ?? ''
  line = line.replace(/\s+(apt|unit|ste|suite|#|lot|bldg|building)\b.*$/i, '').replace(/\s+#.*$/, '')
  line = line.replace(/^\s*\d+[a-z]?(-\d+[a-z]?)?\s+/i, '')
  const normalized = normalizeStreetName(line)
  return normalized.length > 0 ? normalized : undefined
}

function streetMatches(roadName: string | null, street: string): boolean {
  if (!roadName) return false
  const road = normalizeStreetName(roadName)
  if (road === street) return true
  // Tolerate a missing leading direction on either side ("Oak St" against "W Oak St").
  const strip = (s: string) => s.replace(/^(n|s|e|w|ne|nw|se|sw) /, '')
  return strip(road) === strip(street)
}

const describeRoad = (road: RoadInfo) =>
  road.name ? `${road.name} (${road.roadClass.replace(/_/g, ' ')})` : `an unnamed ${road.roadClass.replace(/_/g, ' ')} road`

type Candidate = RoadInfo & { id: number }

const nearestOf = (roads: readonly Candidate[], keep: (r: Candidate) => boolean): Candidate | null => {
  let best: Candidate | null = null
  for (const r of roads) if (keep(r) && (!best || r.miles < best.miles)) best = r
  return best
}

/** Scores one home from the roads around it. Pure; exported for tests. */
export function judgeQuiet(home: EnrichHome & LatLon, roads: readonly Road[]): QuietHomeResult {
  const homeRoadLimitMiles = HOME_ROAD_RADIUS_M / 1609.344
  const majorLimitMiles = QUIET_MIN_HIGHWAY_MILES + 0.01
  const street = streetFromAddress(home.address)
  const candidates: Candidate[] = roads.map(road => ({
    id: road.id,
    name: road.name,
    roadClass: road.roadClass,
    miles: pointToPolylineMiles(home, road.line)
  }))

  const isMajor = (r: Candidate) => MAJOR.has(r.roadClass) && r.miles <= majorLimitMiles
  const isHomeRoad = (r: Candidate) => HOME_ROADS.has(r.roadClass) && r.miles <= homeRoadLimitMiles
  const addressRoad = street ? nearestOf(candidates, r => isHomeRoad(r) && streetMatches(r.name, street)) : null
  const homeRoad = addressRoad ?? nearestOf(candidates, isHomeRoad)

  const round = (r: Candidate | null): RoadInfo | null => (r ? { name: r.name, roadClass: r.roadClass, miles: roundMiles(r.miles) } : null)
  const major = round(nearestOf(candidates, isMajor))
  if (!homeRoad) {
    return {
      status: 'unknown_road',
      nearestMajorRoad: major,
      why: 'could not tell which road the home is on'
    }
  }

  // Every other way counts, whatever its name: skip only the home's own road (by way id).
  const other = (r: Candidate) => r.id !== homeRoad.id
  const nearestHighway = nearestOf(candidates, r => other(r) && isMajor(r) && HIGHWAY_CLASSES.has(r.roadClass))
  const nearestOtherMajor = nearestOf(candidates, r => other(r) && isMajor(r))

  const reasons: string[] = []
  const roadIsQuiet = QUIET.has(homeRoad.roadClass)
  if (!roadIsQuiet) reasons.push(`on ${describeRoad(homeRoad)}`)
  if (nearestHighway && nearestHighway.miles < QUIET_MIN_HIGHWAY_MILES) {
    reasons.push(`${roundMiles(nearestHighway.miles)} mi from ${describeRoad(nearestHighway)}`)
  } else if (nearestOtherMajor && nearestOtherMajor.miles < QUIET_MIN_MAJOR_MILES) {
    reasons.push(`${roundMiles(nearestOtherMajor.miles)} mi from ${describeRoad(nearestOtherMajor)}`)
  }
  const quiet = roadIsQuiet && reasons.length === 0
  const why = quiet
    ? `on ${describeRoad(homeRoad)}, ${major ? `${major.miles} mi from the nearest major road` : 'no major road within a quarter mile'}`
    : `not quiet: ${reasons.join('; ')}`

  return {
    status: 'measured',
    quiet,
    road: { ...round(homeRoad)!, matchedBy: addressRoad ? 'address' : 'nearest' },
    nearestMajorRoad: major,
    why
  }
}

/** The roads around one home, from the places file. */
export function roadsAround(db: PlacesDb, home: LatLon): Road[] {
  return db.roadsNear(home, HOME_ROADS_KEEP_MILES)
    .filter(road => pointToPolylineMiles(home, road.line) <= HOME_ROADS_KEEP_MILES)
}

/** Measures "quiet street" for every home from the places file's roads. */
export function measureQuietStreet(
  db: PlacesDb,
  homes: readonly EnrichHome[],
  source: EnrichmentSource,
  options: { signal?: AbortSignal } = {}
): QuietCriterionResult {
  const results: Record<string, QuietHomeResult> = {}
  let checked = 0
  for (const home of homes) {
    if (options.signal?.aborted) results[home.id] = { status: 'unavailable', reason: NOT_CHECKED_IN_TIME }
    else if (!hasValidCoordinates(home)) results[home.id] = { status: 'unavailable', reason: 'the listing has no coordinates' }
    else if (checked >= MAX_QUIET_HOMES) results[home.id] = { status: 'unavailable', reason: 'too many homes to check' }
    else if (!db.covers(home)) results[home.id] = { status: 'unavailable', reason: OUTSIDE_COVERAGE }
    else {
      checked++
      results[home.id] = judgeQuiet(home, roadsAround(db, home))
    }
  }
  const status = statusOf(results)
  const out: QuietCriterionResult = {
    criterion: 'quiet_street',
    status,
    matching: Object.values(results).filter(r => r.status === 'measured' && r.quiet).length,
    homes: results,
    source
  }
  if (status === 'unverified') {
    out.reason = ENRICHMENT_UNAVAILABLE
    out.detail = firstReason(results)
  }
  return out
}
