// Widget-only media for a home. RentCast has no photos. Two optional sources, both served through
// this server's own routes (see src/images.ts), never with a key in the browser:
// - a photo found by a web image search (HOME_PHOTOS_ENABLED, src/photos/): Google's thumbnail of
//   a result naming the address, stored here and served from /img/home/:id. It wins when stored.
// - Street View (STREET_VIEW_ENABLED), a paid Google feature that is off until a key and quota exist.
// Otherwise, or when the server does not know its public URL, the widget shows a placeholder. The
// "see photos" link is a plain web search for the address.
import type { Listing } from '../core/index.js'
import { HOME_PHOTO_PATH, STREET_VIEW_PATH } from '../images.js'
import { PHOTO_CAPTION, type PhotoService } from '../photos/index.js'

export interface HomeImage {
  /** Image URL, or null to show a placeholder. */
  url: string | null
  kind: 'photo' | 'street_view' | 'placeholder'
  /** Caption, e.g. "Street view". */
  label: string
  /**
   * Set (true) only on a photo still being looked up when the result was sent: its URL answers 404
   * until the photo is stored, so the widget tries it again a few times before showing the
   * placeholder.
   */
  pending?: true
}

export const PLACEHOLDER_IMAGE: HomeImage = { url: null, kind: 'placeholder', label: 'No photo available' }

export interface MediaServices {
  imageBaseUrl: string | null
  streetViewEnabled?: boolean
  photos?: Pick<PhotoService, 'hasPhoto'> & Partial<Pick<PhotoService, 'pending'>>
}

/**
 * Reads only: a stored photo, else a photo whose lookup is still queued or running (marked pending),
 * else Street View when on, else a placeholder. Never starts a lookup.
 */
export function homeImage(services: MediaServices, l: Pick<Listing, 'id'>): HomeImage {
  if (!services.imageBaseUrl) return { ...PLACEHOLDER_IMAGE }
  const id = encodeURIComponent(l.id)
  if (services.photos?.hasPhoto(l.id)) {
    return { url: `${services.imageBaseUrl}${HOME_PHOTO_PATH}/${id}`, kind: 'photo', label: PHOTO_CAPTION }
  }
  if (services.photos?.pending?.(l.id)) {
    return { url: `${services.imageBaseUrl}${HOME_PHOTO_PATH}/${id}`, kind: 'photo', label: PHOTO_CAPTION, pending: true }
  }
  if (services.streetViewEnabled === false) return { ...PLACEHOLDER_IMAGE }
  return { url: `${services.imageBaseUrl}${STREET_VIEW_PATH}/${id}`, kind: 'street_view', label: 'Street view' }
}

/** A web search for the listing's address, or null when it has none. */
export function photosSearchUrl(l: Pick<Listing, 'formattedAddress'>): string | null {
  if (!l.formattedAddress) return null
  return `https://www.google.com/search?q=${encodeURIComponent(`${l.formattedAddress} listing photos`)}`
}
