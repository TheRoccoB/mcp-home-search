// Turns a parsed search into one canonical form, so equal searches look equal (useful for cache
// keys) and the rest of the core can rely on defaults being filled in. Pure.
import {
  DEFAULT_LIMIT,
  DEFAULT_SORT,
  SearchHomesInputSchema,
  type Location,
  type Near,
  type NiceToHave,
  type SearchCriteria,
  type SearchHomesInput,
  type SortOrder
} from './schema.js'

/** A valid search with defaults applied, duplicates removed and spelling made canonical. */
export type NormalizedCriteria = Omit<SearchCriteria, 'sort' | 'limit'> & {
  sort: SortOrder
  limit: number
}

/**
 * Validates `input` (throws zod's error when invalid) and returns its canonical form:
 * - state codes upper-cased, city whitespace collapsed, repeated locations dropped;
 * - repeated property types and free-text criteria dropped (free text compared case-insensitively);
 * - one `near` entry per kind, keeping the tightest distance;
 * - `quiet_street: false` dropped (it states no criterion), and an empty `nice_to_have` dropped;
 * - `sort` and `limit` defaults filled in.
 * Running it twice gives the same result.
 */
export function normalizeCriteria(input: SearchHomesInput | SearchCriteria): NormalizedCriteria {
  const parsed = SearchHomesInputSchema.parse(input)
  const { sort, limit, nice_to_have: nice, ...rest } = parsed
  const out: NormalizedCriteria = {
    ...rest,
    locations: dedupeLocations(parsed.locations.map(normalizeLocation)),
    property_types: dedupe(parsed.property_types),
    near: normalizeNear(parsed.near),
    quiet_street: parsed.quiet_street === true ? true : undefined,
    other_criteria: dedupeText(parsed.other_criteria),
    mentioned_protected_characteristics: parsed.mentioned_protected_characteristics,
    sort: sort ?? DEFAULT_SORT,
    limit: limit ?? DEFAULT_LIMIT
  }
  const niceOut = nice ? normalizeNice(nice) : undefined
  if (niceOut) out.nice_to_have = niceOut
  return stripUndefined(out)
}

function normalizeLocation(loc: Location): Location {
  return stripUndefined({
    city: loc.city?.replace(/\s+/g, ' '),
    state: loc.state?.toUpperCase(),
    county: loc.county?.replace(/\s+/g, ' '),
    zip_code: loc.zip_code,
    latitude: loc.latitude,
    longitude: loc.longitude,
    radius_miles: loc.radius_miles
  })
}

function locationKey(loc: Location): string {
  return JSON.stringify([loc.city?.toLowerCase(), loc.state, loc.county?.toLowerCase(), loc.zip_code, loc.latitude, loc.longitude, loc.radius_miles])
}

function dedupeLocations(locs: Location[]): Location[] {
  const seen = new Set<string>()
  return locs.filter((loc) => {
    const key = locationKey(loc)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function dedupe<T>(items: readonly T[] | undefined): T[] | undefined {
  return items ? [...new Set(items)] : undefined
}

function dedupeText(items: readonly string[] | undefined): string[] | undefined {
  if (!items) return undefined
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    const text = item.replace(/\s+/g, ' ')
    const key = text.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(text)
  }
  return out.length > 0 ? out : undefined
}

function normalizeNear(near: readonly Near[] | undefined): Near[] | undefined {
  if (!near || near.length === 0) return undefined
  const byKind = new Map<Near['kind'], Near>()
  for (const item of near) {
    const prev = byKind.get(item.kind)
    if (!prev || item.max_miles < prev.max_miles) byKind.set(item.kind, { kind: item.kind, max_miles: item.max_miles })
  }
  // Keep the order in which kinds first appeared.
  return [...new Set(near.map(n => n.kind))].map(kind => byKind.get(kind) as Near)
}

function normalizeNice(nice: NiceToHave): NiceToHave | undefined {
  const out = stripUndefined({
    ...nice,
    property_types: dedupe(nice.property_types),
    near: normalizeNear(nice.near),
    quiet_street: nice.quiet_street === true ? true : undefined,
    other_criteria: dedupeText(nice.other_criteria)
  })
  return Object.keys(out).length > 0 ? out : undefined
}

function stripUndefined<T extends object>(obj: T): T {
  for (const key of Object.keys(obj) as (keyof T)[]) {
    if (obj[key] === undefined) delete obj[key]
  }
  return obj
}
