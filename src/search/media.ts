// Widget-only media for a home. RentCast has no photos. Street View images are a paid Google
// feature that is off until a key and quota exist, and when it is on they will be served through
// this server's own counted route, never with the key in the browser. Until that route exists the
// widget gets a placeholder. The "see photos" link is a plain web search for the address.
import type { Listing } from '../core/index.js'

export interface HomeImage {
  /** Image URL, or null to show a placeholder. */
  url: string | null
  kind: 'street_view' | 'placeholder'
  /** Caption, e.g. "Street view". */
  label: string
}

export function homeImage(_services: { streetViewEnabled: boolean }): HomeImage {
  return { url: null, kind: 'placeholder', label: 'No photo available' }
}

/** A web search for the listing's address, or null when it has none. */
export function photosSearchUrl(l: Pick<Listing, 'formattedAddress'>): string | null {
  if (!l.formattedAddress) return null
  return `https://www.google.com/search?q=${encodeURIComponent(`${l.formattedAddress} listing photos`)}`
}
