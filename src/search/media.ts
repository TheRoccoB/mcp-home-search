// Widget-only media for a home. RentCast has no photos. Street View images are a paid Google
// feature that is off until a key and quota exist; when it is on they are served through this
// server's own counted route (/img/streetview/:id, see src/images.ts), never with the key in the
// browser. While it is off, or the server does not know its public URL, the widget shows a
// placeholder. The "see photos" link is a plain web search for the address.
import type { Listing } from '../core/index.js'
import { STREET_VIEW_PATH } from '../images.js'

export interface HomeImage {
  /** Image URL, or null to show a placeholder. */
  url: string | null
  kind: 'street_view' | 'placeholder'
  /** Caption, e.g. "Street view". */
  label: string
}

export const PLACEHOLDER_IMAGE: HomeImage = { url: null, kind: 'placeholder', label: 'No photo available' }

export function homeImage(services: { imageBaseUrl: string | null }, l: Pick<Listing, 'id'>): HomeImage {
  if (!services.imageBaseUrl) return { ...PLACEHOLDER_IMAGE }
  return {
    url: `${services.imageBaseUrl}${STREET_VIEW_PATH}/${encodeURIComponent(l.id)}`,
    kind: 'street_view',
    label: 'Street view'
  }
}

/** A web search for the listing's address, or null when it has none. */
export function photosSearchUrl(l: Pick<Listing, 'formattedAddress'>): string | null {
  if (!l.formattedAddress) return null
  return `https://www.google.com/search?q=${encodeURIComponent(`${l.formattedAddress} listing photos`)}`
}
