// The check a Google Images result must pass before its thumbnail is used: it must be Google's own
// thumbnail copy, landscape and big enough, and its title or link must name this home's address.
// Pure functions, no network.
import { z } from 'zod'

/** Only results from the top of the list are considered. */
export const TOP_RESULTS = 3
export const MIN_THUMBNAIL_WIDTH = 200
const THUMBNAIL_HOST = /^encrypted-tbn\d\.gstatic\.com$/

export const SerperImageSchema = z.object({
  title: z.string().optional(),
  imageUrl: z.string().optional(),
  imageWidth: z.number().optional(),
  imageHeight: z.number().optional(),
  thumbnailUrl: z.string().optional(),
  thumbnailWidth: z.number().optional(),
  thumbnailHeight: z.number().optional(),
  source: z.string().optional(),
  domain: z.string().optional(),
  link: z.string().optional(),
  position: z.number().optional()
}).loose()
export type SerperImage = z.output<typeof SerperImageSchema>

export const SerperResponseSchema = z.object({
  images: z.array(z.unknown()).optional()
}).loose()

/** The parts of an address the check looks for: the house number and the first real street word. */
export interface AddressKey {
  houseNumber: string
  streetWord: string
}

// Percent-escapes (a link's "%20") count as separators, like hyphens.
const normalize = (text: string): string => text.toLowerCase().replace(/%[0-9a-f]{2}/g, ' ').replace(/-/g, ' ')

/** Spelled-out directionals: "10 North Main St" is keyed on "main", not on "north". */
const DIRECTIONALS = new Set(['north', 'south', 'east', 'west', 'northeast', 'northwest', 'southeast', 'southwest'])

/**
 * "12 N Elmwood Ave, Anytown, ST 00000" (or "12 North Elmwood Ave") gives { houseNumber: "12",
 * streetWord: "elmwood" }. Null
 * when the address has no plain house number or no street word of 3+ letters or digits after it.
 */
export function addressKey(address: string | null | undefined): AddressKey | null {
  if (!address) return null
  const street = normalize(address.split(',')[0] ?? '').trim()
  const m = /^(\d+)\s+(.*)$/.exec(street)
  if (!m) return null
  const words = m[2]!.split(/\s+/).filter(w => /^[a-z0-9]{3,}$/.test(w))
  // A directional is used only when it is the street's name itself ("100 North St").
  const streetWord = words.find(w => !DIRECTIONALS.has(w)) ?? words[0]
  return streetWord ? { houseNumber: m[1]!, streetWord } : null
}

function hasWord(text: string, word: string): boolean {
  return new RegExp(`(^|[^a-z0-9])${word}([^a-z0-9]|$)`).test(text)
}

/** True when `text` names both the house number and the street word as whole words. */
export function namesAddress(text: string | undefined, key: AddressKey): boolean {
  if (!text) return false
  const t = normalize(text)
  return hasWord(t, key.houseNumber) && hasWord(t, key.streetWord)
}

/** The thumbnail URL when it is an https URL on Google's thumbnail host, else null. */
export function thumbnailUrl(raw: string | undefined): URL | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && THUMBNAIL_HOST.test(url.hostname) && !url.username && !url.password && url.port === '' ? url : null
  } catch {
    return null
  }
}

export function isThumbnailHost(hostname: string): boolean {
  return THUMBNAIL_HOST.test(hostname)
}

/** Whether one result passes the check for a listing's address. */
export function passesCheck(image: SerperImage, key: AddressKey): boolean {
  if (!thumbnailUrl(image.thumbnailUrl)) return false
  const w = image.thumbnailWidth ?? 0
  const h = image.thumbnailHeight ?? 0
  if (!(w > h && w >= MIN_THUMBNAIL_WIDTH)) return false
  return namesAddress(image.title, key) || namesAddress(image.link, key)
}

/** The results among the top few that pass the check, best first. */
export function passingResults(images: readonly unknown[], key: AddressKey): SerperImage[] {
  return images.slice(0, TOP_RESULTS)
    .map(raw => SerperImageSchema.safeParse(raw))
    .filter(r => r.success)
    .map(r => r.data)
    .filter(img => passesCheck(img, key))
}
