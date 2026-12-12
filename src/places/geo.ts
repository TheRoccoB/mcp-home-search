// Small spherical-geometry helpers. Distances are straight-line (great circle), in miles.

export interface LatLon {
  lat: number
  lon: number
}

const EARTH_RADIUS_MILES = 3958.8

const rad = (deg: number) => (deg * Math.PI) / 180

/** Great-circle distance in miles between two points (haversine formula). */
export function haversineMiles(a: LatLon, b: LatLon): number {
  const dLat = rad(b.lat - a.lat)
  const dLon = rad(b.lon - a.lon)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(h)))
}

/**
 * Centre of the latitude/longitude bounding box of some points. Good enough for points a few dozen
 * miles apart, which is all the planner groups; not meant for points across the antimeridian.
 */
export function boundingBoxCenter(points: readonly LatLon[]): LatLon {
  if (points.length === 0) throw new Error('boundingBoxCenter needs at least one point')
  const lats = points.map(p => p.lat)
  const lons = points.map(p => p.lon)
  return {
    lat: (Math.min(...lats) + Math.max(...lats)) / 2,
    lon: (Math.min(...lons) + Math.max(...lons)) / 2
  }
}
