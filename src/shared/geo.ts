// The one great-circle distance used everywhere (town planning, the town tag, fixture radius
// searches, enrichment). Pure arithmetic, no imports, so any layer may use it.

export interface LatLon {
  lat: number
  lon: number
}

/** Mean Earth radius in miles (IUGG mean radius, 6371.0088 km, rounded). */
export const EARTH_RADIUS_MILES = 3958.8

const toRad = (deg: number) => (deg * Math.PI) / 180

/** Great-circle (haversine) distance in miles between two points given in degrees. */
export function milesBetween(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = toRad(lat2 - lat1)
  const dLon = toRad(lon2 - lon1)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(h)))
}

/** Great-circle (haversine) distance in miles between two points. */
export function haversineMiles(a: LatLon, b: LatLon): number {
  return milesBetween(a.lat, a.lon, b.lat, b.lon)
}
