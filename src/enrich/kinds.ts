// Kinds of nearby place the search can measure, and the OpenStreetMap tags that define each. The
// places build (scripts/build-places.ts) keeps every OpenStreetMap object (node, way or relation)
// whose tags match one of a kind's tag rules; schools also come from the federal NCES school lists.

export const PLACE_KINDS = [
  'park',
  'playground',
  'grocery',
  'transit_stop',
  'school',
  'hospital',
  'pharmacy',
  'library',
  'gym'
] as const

export type PlaceKind = typeof PLACE_KINDS[number]

/** One OpenStreetMap tag rule: the key has one of these values. */
export interface TagRule {
  key: string
  values: readonly string[]
}

export interface PlaceKindInfo {
  /** Plain label for reports ("grocery store"). */
  label: string
  /** An object counts as this kind when any one rule matches its tags. */
  tags: readonly TagRule[]
}

export const PLACE_KIND_INFO: Record<PlaceKind, PlaceKindInfo> = {
  park: { label: 'park', tags: [{ key: 'leisure', values: ['park'] }] },
  playground: { label: 'playground', tags: [{ key: 'leisure', values: ['playground'] }] },
  grocery: {
    label: 'grocery store',
    tags: [{ key: 'shop', values: ['supermarket', 'grocery', 'greengrocer', 'wholesale'] }]
  },
  transit_stop: {
    label: 'transit stop',
    tags: [
      { key: 'highway', values: ['bus_stop'] },
      { key: 'public_transport', values: ['platform'] },
      { key: 'railway', values: ['station', 'halt', 'tram_stop'] }
    ]
  },
  school: { label: 'school', tags: [{ key: 'amenity', values: ['school'] }] },
  hospital: { label: 'hospital', tags: [{ key: 'amenity', values: ['hospital'] }] },
  pharmacy: { label: 'pharmacy', tags: [{ key: 'amenity', values: ['pharmacy'] }] },
  library: { label: 'library', tags: [{ key: 'amenity', values: ['library'] }] },
  gym: { label: 'gym', tags: [{ key: 'leisure', values: ['fitness_centre'] }] }
}

export function isPlaceKind(value: unknown): value is PlaceKind {
  return typeof value === 'string' && (PLACE_KINDS as readonly string[]).includes(value)
}

/** Every kind an OpenStreetMap object with these tags counts as (often none, sometimes two). */
export function kindsForTags(tags: Readonly<Record<string, unknown>>): PlaceKind[] {
  return PLACE_KINDS.filter(kind => PLACE_KIND_INFO[kind].tags.some((rule) => {
    const value = tags[rule.key]
    return typeof value === 'string' && rule.values.includes(value)
  }))
}

/**
 * The same rules as `osmium tags-filter` expressions ("nwr/leisure=park,playground"), one per tag
 * key, so the build keeps exactly the objects kindsForTags can match.
 */
export function osmiumPlaceFilters(): string[] {
  const byKey = new Map<string, Set<string>>()
  for (const kind of PLACE_KINDS) {
    for (const rule of PLACE_KIND_INFO[kind].tags) {
      const values = byKey.get(rule.key) ?? new Set<string>()
      for (const v of rule.values) values.add(v)
      byKey.set(rule.key, values)
    }
  }
  return [...byKey.entries()].map(([key, values]) => `nwr/${key}=${[...values].join(',')}`)
}
