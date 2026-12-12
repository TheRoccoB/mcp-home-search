// Synthetic OpenStreetMap elements for unit tests (made-up roads and places around 30N 97W).
import type { OverpassElement } from '../../../src/enrich/index.js'

export const M = 1 / 111_320 // one meter of latitude, in degrees
const mLon = M / Math.cos((30 * Math.PI) / 180) // one meter of longitude at 30N

/** An east-west road `metersNorth` of the point (30, -97), 2 km long. */
export function road(id: number, highway: string, name: string | undefined, metersNorth: number): OverpassElement {
  const lat = 30 + metersNorth * M
  return {
    type: 'way',
    id,
    tags: name ? { highway, name } : { highway },
    geometry: [{ lat, lon: -97 - 1000 * mLon }, { lat, lon: -97 + 1000 * mLon }]
  }
}

/** A point `metersNorth` and `metersEast` of (30, -97). */
export function at(metersNorth: number, metersEast = 0): { lat: number, lon: number } {
  return { lat: 30 + metersNorth * M, lon: -97 + metersEast * mLon }
}
