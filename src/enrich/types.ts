import type { PlaceKind } from './kinds.js'

/** The fields enrichment needs from a listing. `address` is the street line ("12 Oak St"). */
export interface EnrichHome {
  id: string
  lat: number
  lon: number
  address?: string
}

/**
 * Where enrichment data comes from, carried on every result so the tool output and the widget can
 * credit it: OpenStreetMap data is under the ODbL, which requires attribution wherever it is shown.
 */
export const OSM_SOURCE = {
  name: 'OpenStreetMap',
  attribution: '© OpenStreetMap contributors',
  license: 'ODbL',
  url: 'https://www.openstreetmap.org/copyright'
} as const

export type EnrichmentSource = typeof OSM_SOURCE

/** Reason text for a criterion that could not be checked because OpenStreetMap failed. */
export const ENRICHMENT_UNAVAILABLE = 'enrichment unavailable'

/**
 * How a whole criterion came out:
 * - measured: every home was checked.
 * - partial: some homes were checked; the rest carry status "unavailable".
 * - unverified: no home could be checked; `reason` is ENRICHMENT_UNAVAILABLE (plus `detail`).
 */
export type CriterionStatus = 'measured' | 'partial' | 'unverified'

export interface NearestPlace {
  status: 'measured'
  miles: number
  name: string | null
  /** True when the place is within the requested distance. */
  meets: boolean
}

export interface NoPlaceWithin {
  status: 'none_within'
  /** Nothing of this kind within this many miles (the distance searched). */
  searchedMiles: number
  meets: false
}

export interface HomeUnavailable {
  status: 'unavailable'
  reason: string
}

export type NearbyHomeResult = NearestPlace | NoPlaceWithin | HomeUnavailable

export interface NearbyCriterionResult {
  criterion: 'near'
  kind: PlaceKind
  label: string
  maxMiles: number
  /** Distance searched around each home; places farther away are not seen. */
  searchedMiles: number
  status: CriterionStatus
  reason?: string
  detail?: string
  /** Homes within maxMiles of a place of this kind. */
  matching: number
  homes: Record<string, NearbyHomeResult>
  queries: number
  fromCache: boolean
  /**
   * Attribution for the place names and distances (OpenStreetMap, ODbL). Always set by
   * measureNearby; optional only so reports built by hand elsewhere still type-check.
   */
  source?: EnrichmentSource
}

export interface RoadInfo {
  name: string | null
  roadClass: string
  miles: number
}

export interface QuietMeasured {
  status: 'measured'
  quiet: boolean
  /** The road the home is on: matched by the address's street name, else the nearest road. */
  road: RoadInfo & { matchedBy: 'address' | 'nearest' }
  /** Nearest major road (secondary or bigger) within a quarter mile, or null. */
  nearestMajorRoad: RoadInfo | null
  /** One line for the model and the card, such as "on a residential street, 0.4 mi from ...". */
  why: string
}

export interface QuietUnknownRoad {
  status: 'unknown_road'
  nearestMajorRoad: RoadInfo | null
  why: string
}

export type QuietHomeResult = QuietMeasured | QuietUnknownRoad | HomeUnavailable

export interface QuietCriterionResult {
  criterion: 'quiet_street'
  status: CriterionStatus
  reason?: string
  detail?: string
  /** Homes that scored quiet. */
  matching: number
  homes: Record<string, QuietHomeResult>
  /** Overpass requests attempted (homes answered from the per-home cache need none). */
  queries: number
  fromCache: boolean
  /** Attribution for the road names and classes (OpenStreetMap, ODbL). Always set by measureQuietStreet. */
  source?: EnrichmentSource
}
