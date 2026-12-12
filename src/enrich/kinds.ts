// Kinds of nearby place the search can measure, and the OpenStreetMap tags that define each.
// The selectors are Overpass QL filters applied to nodes, ways and relations.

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

export interface PlaceKindInfo {
  /** Plain label for reports ("grocery store"). */
  label: string
  /** One or more Overpass tag filters; a place matching any of them counts. */
  selectors: readonly string[]
}

export const PLACE_KIND_INFO: Record<PlaceKind, PlaceKindInfo> = {
  park: { label: 'park', selectors: ['["leisure"="park"]'] },
  playground: { label: 'playground', selectors: ['["leisure"="playground"]'] },
  grocery: {
    label: 'grocery store',
    selectors: ['["shop"~"^(supermarket|grocery|greengrocer|wholesale)$"]']
  },
  transit_stop: {
    label: 'transit stop',
    selectors: [
      '["highway"="bus_stop"]',
      '["public_transport"="platform"]',
      '["railway"~"^(station|halt|tram_stop)$"]'
    ]
  },
  school: { label: 'school', selectors: ['["amenity"="school"]'] },
  hospital: { label: 'hospital', selectors: ['["amenity"="hospital"]'] },
  pharmacy: { label: 'pharmacy', selectors: ['["amenity"="pharmacy"]'] },
  library: { label: 'library', selectors: ['["amenity"="library"]'] },
  gym: { label: 'gym', selectors: ['["leisure"="fitness_centre"]'] }
}

export function isPlaceKind(value: unknown): value is PlaceKind {
  return typeof value === 'string' && (PLACE_KINDS as readonly string[]).includes(value)
}
