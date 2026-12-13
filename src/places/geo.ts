// Small spherical-geometry helpers. Distances are straight-line (great circle), in miles.

import type { LatLon } from '../shared/geo.js'

export { haversineMiles, type LatLon } from '../shared/geo.js'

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
