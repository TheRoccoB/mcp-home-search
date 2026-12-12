import type { BBox, LatLon } from './geo.js'
import { PLACE_KIND_INFO, type PlaceKind } from './kinds.js'
import { OVERPASS_QUERY_TIMEOUT_S } from './overpass.js'

// Overpass QL builders. Queries must be deterministic (same input, same text): the cache and the
// recorded test fixtures are keyed by the exact query text.

const header = () => `[out:json][timeout:${OVERPASS_QUERY_TIMEOUT_S}];`
const coord = (v: number) => v.toFixed(6)
const bboxText = (b: BBox) => `${coord(b.south)},${coord(b.west)},${coord(b.north)},${coord(b.east)}`

/**
 * Every place of one kind inside a box. Nodes come with their position; ways and relations
 * (parks, school grounds) with their full outline, so the distance is to the area itself and not
 * to its bounding box (a diagonal greenbelt's box covers a lot of town that is not park).
 */
export function placesQuery(kind: PlaceKind, box: BBox): string {
  const at = bboxText(box)
  const selectors = PLACE_KIND_INFO[kind].selectors
  const nodes = selectors.map(selector => `node${selector}(${at});`).join('')
  const areas = selectors.map(selector => `way${selector}(${at});relation${selector}(${at});`).join('')
  return `${header()}(${nodes});out;(${areas});out geom;`
}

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

const classRegex = (classes: readonly string[]) => `^(${classes.join('|')})$`

/** Roads around each home: the ones it may be on, and major roads within a quarter mile. */
export function roadsQuery(points: readonly LatLon[]): string {
  const home = classRegex(HOME_ROAD_CLASSES)
  const major = classRegex(MAJOR_ROAD_CLASSES)
  const statements = points.map((p) => {
    const at = `${coord(p.lat)},${coord(p.lon)}`
    return `way(around:${HOME_ROAD_RADIUS_M},${at})["highway"~"${home}"];`
      + `way(around:${MAJOR_ROAD_RADIUS_M},${at})["highway"~"${major}"];`
  })
  return `${header()}(${statements.join('')});out geom;`
}
