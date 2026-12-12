// Small geometry helpers for enrichment. Distances are straight-line ("as the crow flies"), in
// miles, which is what the criteria report says they are.

export interface LatLon {
  lat: number
  lon: number
}

/** South, west, north, east, in degrees (the order Overpass uses). */
export interface BBox {
  south: number
  west: number
  north: number
  east: number
}

export const EARTH_RADIUS_MILES = 3958.7613
export const METERS_PER_MILE = 1609.344
const MILES_PER_DEGREE_LAT = (Math.PI * EARTH_RADIUS_MILES) / 180

const toRad = (deg: number) => (deg * Math.PI) / 180

/** Great-circle distance in miles. */
export function haversineMiles(a: LatLon, b: LatLon): number {
  const dLat = toRad(b.lat - a.lat)
  const dLon = toRad(b.lon - a.lon)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(h)))
}

// Local flat projection around a reference point, in miles. Accurate to well under 1% over the
// few miles enrichment looks at, and lets point-to-segment distances use plain vector maths.
function project(p: LatLon, ref: LatLon): { x: number, y: number } {
  return {
    x: (p.lon - ref.lon) * MILES_PER_DEGREE_LAT * Math.cos(toRad(ref.lat)),
    y: (p.lat - ref.lat) * MILES_PER_DEGREE_LAT
  }
}

/** Distance in miles from a point to the segment a-b. */
export function pointToSegmentMiles(p: LatLon, a: LatLon, b: LatLon): number {
  const pa = project(a, p)
  const pb = project(b, p)
  const dx = pb.x - pa.x
  const dy = pb.y - pa.y
  const len2 = dx * dx + dy * dy
  // The point is the origin of the projection, so project it onto a-b from there.
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(pa.x * dx + pa.y * dy) / len2))
  return Math.hypot(pa.x + t * dx, pa.y + t * dy)
}

/** Distance in miles from a point to a polyline (a road). Infinity for an empty line. */
export function pointToPolylineMiles(p: LatLon, line: readonly LatLon[]): number {
  if (line.length === 0) return Infinity
  if (line.length === 1) return haversineMiles(p, line[0]!)
  let best = Infinity
  for (let i = 1; i < line.length; i++) {
    best = Math.min(best, pointToSegmentMiles(p, line[i - 1]!, line[i]!))
  }
  return best
}

/** Distance in miles from a point to the nearest of several polylines. Infinity for none. */
export function pointToPolylinesMiles(p: LatLon, lines: readonly (readonly LatLon[])[]): number {
  let best = Infinity
  for (const line of lines) best = Math.min(best, pointToPolylineMiles(p, line))
  return best
}

/**
 * Whether a point is inside the area bounded by `lines`, by the even-odd rule: the lines must
 * together form closed rings (an outline, holes included), in any order and direction.
 */
export function pointInRings(p: LatLon, lines: readonly (readonly LatLon[])[]): boolean {
  let inside = false
  for (const line of lines) {
    for (let i = 1; i < line.length; i++) {
      // Cast a ray from the point due east (along +x in the local projection) and count crossings.
      const a = project(line[i - 1]!, p)
      const b = project(line[i]!, p)
      if ((a.y > 0) === (b.y > 0)) continue
      const x = a.x + ((0 - a.y) * (b.x - a.x)) / (b.y - a.y)
      if (x > 0) inside = !inside
    }
  }
  return inside
}

/** Distance in miles from a point to a box: 0 inside it, else to its nearest edge or corner. */
export function pointToBBoxMiles(p: LatLon, box: BBox): number {
  const lat = Math.min(Math.max(p.lat, box.south), box.north)
  const lon = Math.min(Math.max(p.lon, box.west), box.east)
  return haversineMiles(p, { lat, lon })
}

/** The smallest box holding every point, or undefined for none. */
export function bboxOf(points: readonly LatLon[]): BBox | undefined {
  if (points.length === 0) return undefined
  let south = Infinity
  let west = Infinity
  let north = -Infinity
  let east = -Infinity
  for (const p of points) {
    south = Math.min(south, p.lat)
    north = Math.max(north, p.lat)
    west = Math.min(west, p.lon)
    east = Math.max(east, p.lon)
  }
  return { south, west, north, east }
}

/**
 * Grows a box by `miles` on every side, then rounds it outward to a grid of `gridDegrees`, so
 * nearby searches produce the same box and share the cache.
 */
export function padBBox(box: BBox, miles: number, gridDegrees = 0.01): BBox {
  const dLat = miles / MILES_PER_DEGREE_LAT
  // Widen longitude by the latitude nearer a pole so the padding is never short.
  const worstLat = Math.min(89, Math.max(Math.abs(box.south), Math.abs(box.north)) + dLat)
  const dLon = miles / (MILES_PER_DEGREE_LAT * Math.cos(toRad(worstLat)))
  const down = (v: number) => Math.floor(v / gridDegrees) * gridDegrees
  const up = (v: number) => Math.ceil(v / gridDegrees) * gridDegrees
  const fix = (v: number) => Number(v.toFixed(6))
  return {
    south: fix(Math.max(-90, down(box.south - dLat))),
    west: fix(Math.max(-180, down(box.west - dLon))),
    north: fix(Math.min(90, up(box.north + dLat))),
    east: fix(Math.min(180, up(box.east + dLon)))
  }
}

/** Area of a box in square degrees (a cheap size check before asking Overpass about it). */
export function bboxAreaDegrees(box: BBox): number {
  return Math.max(0, box.north - box.south) * Math.max(0, box.east - box.west)
}

export function isValidLatLon(p: { lat?: unknown, lon?: unknown }): p is LatLon {
  return typeof p.lat === 'number' && typeof p.lon === 'number'
    && Number.isFinite(p.lat) && Number.isFinite(p.lon)
    && p.lat >= -90 && p.lat <= 90 && p.lon >= -180 && p.lon <= 180
}

/** Whether a home's coordinates are usable (finite and in range). */
export function hasValidCoordinates(p: LatLon): boolean {
  return isValidLatLon(p)
}

export const milesToMeters = (miles: number) => miles * METERS_PER_MILE

/** Rounds miles for display and for the model: 2 decimals under a mile, 1 above. */
export function roundMiles(miles: number): number {
  return miles < 1 ? Math.round(miles * 100) / 100 : Math.round(miles * 10) / 10
}
