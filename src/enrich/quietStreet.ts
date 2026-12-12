import { hasValidCoordinates, isValidLatLon, pointToPolylineMiles, roundMiles, type LatLon } from './geo.js'
import { OverpassUnavailableError, type OverpassClient, type OverpassElement } from './overpass.js'
import { HOME_ROAD_CLASSES, HOME_ROAD_RADIUS_M, MAJOR_ROAD_CLASSES, roadsQuery } from './queries.js'
import { statusOf } from './nearby.js'
import {
  ENRICHMENT_UNAVAILABLE,
  type EnrichHome,
  type QuietCriterionResult,
  type QuietHomeResult,
  type RoadInfo
} from './types.js'

// "Quiet street", from OpenStreetMap road data. A home is quiet when:
//   1. the road it is on is a residential street, a living street or an unclassified minor road,
//   2. no primary or secondary road (or their ramps) is within QUIET_MIN_MAJOR_MILES, and
//   3. no motorway or trunk road (or their ramps) is within QUIET_MIN_HIGHWAY_MILES.
// The road a home is on is the nearby road whose name matches the listing's street, or failing
// that the nearest road. Distances are straight-line from the listing's coordinates.

export const QUIET_ROAD_CLASSES = ['residential', 'living_street', 'unclassified'] as const
export const QUIET_MIN_MAJOR_MILES = 0.1
export const QUIET_MIN_HIGHWAY_MILES = 0.25
/** Homes per Overpass query; bigger lists are split. */
export const ROAD_QUERY_CHUNK = 50
/** At most this many homes are checked per search; the rest are reported as unavailable. */
export const MAX_QUIET_HOMES = 300

const HIGHWAY_CLASSES = new Set(['motorway', 'motorway_link', 'trunk', 'trunk_link'])
const MAJOR = new Set<string>(MAJOR_ROAD_CLASSES)
const HOME_ROADS = new Set<string>(HOME_ROAD_CLASSES)
const QUIET = new Set<string>(QUIET_ROAD_CLASSES)

export interface Road {
  name: string | null
  roadClass: string
  line: LatLon[]
}

export function roadsFromElements(elements: readonly OverpassElement[]): Road[] {
  const seen = new Set<number>()
  const roads: Road[] = []
  for (const el of elements) {
    if (el.type !== 'way' || seen.has(el.id)) continue
    seen.add(el.id)
    const roadClass = el.tags?.highway
    if (!roadClass || !el.geometry) continue
    const line = el.geometry.filter((p): p is LatLon => !!p && isValidLatLon(p))
    if (line.length === 0) continue
    roads.push({ name: el.tags?.name ?? el.tags?.ref ?? null, roadClass, line })
  }
  return roads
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

/** Scores one home from the roads around it. Pure; exported for tests. */
export function judgeQuiet(home: EnrichHome & LatLon, roads: readonly Road[]): QuietHomeResult {
  const homeRoadLimitMiles = HOME_ROAD_RADIUS_M / 1609.344
  let nearestMajor: RoadInfo | null = null
  let nearestHighway: RoadInfo | null = null
  let nearestRoad: RoadInfo | null = null
  let addressRoad: RoadInfo | null = null
  const street = streetFromAddress(home.address)

  for (const road of roads) {
    const miles = pointToPolylineMiles(home, road.line)
    const info: RoadInfo = { name: road.name, roadClass: road.roadClass, miles }
    if (MAJOR.has(road.roadClass) && miles <= QUIET_MIN_HIGHWAY_MILES + 0.01) {
      if (!nearestMajor || miles < nearestMajor.miles) nearestMajor = info
      if (HIGHWAY_CLASSES.has(road.roadClass) && (!nearestHighway || miles < nearestHighway.miles)) nearestHighway = info
    }
    if (HOME_ROADS.has(road.roadClass) && miles <= homeRoadLimitMiles) {
      if (!nearestRoad || miles < nearestRoad.miles) nearestRoad = info
      if (street && streetMatches(road.name, street) && (!addressRoad || miles < addressRoad.miles)) addressRoad = info
    }
  }

  const round = (r: RoadInfo | null): RoadInfo | null => (r ? { ...r, miles: roundMiles(r.miles) } : null)
  const major = round(nearestMajor)
  const homeRoad = addressRoad ?? nearestRoad
  if (!homeRoad) {
    return {
      status: 'unknown_road',
      nearestMajorRoad: major,
      why: 'could not tell which road the home is on'
    }
  }

  const reasons: string[] = []
  const roadIsQuiet = QUIET.has(homeRoad.roadClass)
  if (!roadIsQuiet) reasons.push(`on ${describeRoad(homeRoad)}`)
  if (nearestHighway && nearestHighway.miles < QUIET_MIN_HIGHWAY_MILES) {
    reasons.push(`${roundMiles(nearestHighway.miles)} mi from ${describeRoad(nearestHighway)}`)
  } else if (nearestMajor && nearestMajor.miles < QUIET_MIN_MAJOR_MILES && nearestMajor.name !== homeRoad.name) {
    reasons.push(`${roundMiles(nearestMajor.miles)} mi from ${describeRoad(nearestMajor)}`)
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

/** Measures "quiet street" for every home. Never throws for Overpass failures. */
export async function measureQuietStreet(
  client: OverpassClient,
  homes: readonly EnrichHome[]
): Promise<QuietCriterionResult> {
  const results: Record<string, QuietHomeResult> = {}
  const located: Array<EnrichHome & LatLon> = []
  for (const home of homes) {
    if (!hasValidCoordinates(home)) results[home.id] = { status: 'unavailable', reason: 'the listing has no coordinates' }
    else if (located.length >= MAX_QUIET_HOMES) results[home.id] = { status: 'unavailable', reason: 'too many homes to check' }
    else located.push(home)
  }

  // A stable order makes the same set of homes produce the same queries, so the cache works.
  const ordered = [...located].sort((a, b) => a.lat - b.lat || a.lon - b.lon || a.id.localeCompare(b.id))
  let queries = 0
  let allFromCache = true
  const failures: string[] = []
  for (let i = 0; i < ordered.length; i += ROAD_QUERY_CHUNK) {
    const chunk = ordered.slice(i, i + ROAD_QUERY_CHUNK)
    queries++
    let roads: Road[]
    try {
      const result = await client.query(roadsQuery(chunk))
      allFromCache &&= result.fromCache
      roads = roadsFromElements(result.elements)
    } catch (error) {
      if (!(error instanceof OverpassUnavailableError)) console.error('[enrich] unexpected error', error)
      failures.push(error instanceof Error ? error.message : String(error))
      for (const home of chunk) results[home.id] = { status: 'unavailable', reason: ENRICHMENT_UNAVAILABLE }
      continue
    }
    for (const home of chunk) results[home.id] = judgeQuiet(home, roads)
  }

  const status = statusOf(results)
  const out: QuietCriterionResult = {
    criterion: 'quiet_street',
    status,
    matching: Object.values(results).filter(r => r.status === 'measured' && r.quiet).length,
    homes: results,
    queries,
    fromCache: queries > 0 && failures.length === 0 && allFromCache
  }
  if (status === 'unverified') out.reason = ENRICHMENT_UNAVAILABLE
  if (failures.length > 0) out.detail = failures[0]
  return out
}
