// The check a Google Images result must pass before its thumbnail is used: it must be Google's own
// thumbnail copy, landscape and big enough, and its title or link must name this home's address
// (house number, street word, and the street type when both sides name one).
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
  /**
   * The street type ("ct", "ave"), in one canonical spelling, when the address has one. A result
   * that names a different type right after the street word is another street.
   */
  streetType?: string
  /** The address's words between the street word and its type ("luther king jr" in "Martin Luther King Jr Blvd"). */
  between?: string[]
}

/** Street types and their spellings, all mapped to one canonical form. */
const STREET_TYPES: Record<string, string[]> = {
  st: ['st', 'street', 'str'],
  ave: ['ave', 'avenue', 'av', 'aven', 'avn'],
  rd: ['rd', 'road'],
  dr: ['dr', 'drive', 'drv'],
  ct: ['ct', 'court', 'crt'],
  ln: ['ln', 'lane'],
  blvd: ['blvd', 'boulevard', 'boul', 'blv'],
  pl: ['pl', 'place'],
  way: ['way', 'wy'],
  ter: ['ter', 'terrace', 'terr'],
  cir: ['cir', 'circle', 'circ'],
  pkwy: ['pkwy', 'parkway', 'pky', 'pkway'],
  hwy: ['hwy', 'highway'],
  trl: ['trl', 'trail'],
  cv: ['cv', 'cove'],
  sq: ['sq', 'square'],
  aly: ['aly', 'alley'],
  loop: ['loop'],
  xing: ['xing', 'crossing'],
  expy: ['expy', 'expressway'],
  fwy: ['fwy', 'freeway'],
  tpke: ['tpke', 'turnpike'],
  pike: ['pike']
}
const STREET_TYPE = new Map(Object.entries(STREET_TYPES).flatMap(([canon, spellings]) => spellings.map(s => [s, canon] as const)))

const tokens = (text: string): string[] => normalize(text).split(/[^a-z0-9]+/).filter(Boolean)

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
  if (!streetWord) return null
  const key: AddressKey = { houseNumber: m[1]!, streetWord }
  // The street type: the first type word after the street word ("Elmwood Ct Unit 4" gives "ct").
  const rest = tokens(m[2]!)
  const at = rest.indexOf(streetWord)
  for (let i = at + 1; at >= 0 && i < rest.length; i++) {
    const type = STREET_TYPE.get(rest[i]!)
    if (type) {
      key.streetType = type
      key.between = rest.slice(at + 1, i)
      break
    }
  }
  return key
}

/**
 * The street types `text` names right after the street word (allowing the address's own words in
 * between), one per mention of the street word that is followed by a type.
 */
function typesAfterStreetWord(text: string, key: AddressKey): string[] {
  const t = tokens(text)
  const between = new Set(key.between ?? [])
  const found: string[] = []
  t.forEach((word, i) => {
    if (word !== key.streetWord) return
    for (let j = i + 1; j < t.length && j <= i + 1 + between.size; j++) {
      const type = STREET_TYPE.get(t[j]!)
      if (type) {
        found.push(type)
        return
      }
      if (!between.has(t[j]!)) return
    }
  })
  return found
}

/**
 * False when both the address and `text` name a street type and they differ: "12 Elmwood Ct" is
 * not "12 Elmwood Ave". When either side names none, the type does not decide.
 */
export function streetTypeAgrees(text: string, key: AddressKey): boolean {
  if (!key.streetType) return true
  const found = typesAfterStreetWord(text, key)
  return found.length === 0 || found.includes(key.streetType)
}

function hasWord(text: string, word: string): boolean {
  return new RegExp(`(^|[^a-z0-9])${word}([^a-z0-9]|$)`).test(text)
}

/** True when `text` names both the house number and the street word as whole words. */
export function namesAddress(text: string | undefined, key: AddressKey): boolean {
  if (!text) return false
  const t = normalize(text)
  return hasWord(t, key.houseNumber) && hasWord(t, key.streetWord) && streetTypeAgrees(text, key)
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
