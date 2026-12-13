// What the search core consumes: listings (shaped like RentCast's listing records), the areas a
// search covers, and enrichment measured per home. Producers: src/rentcast (listings),
// src/places (areas) and src/enrich (enrichment). No I/O here.
import { z } from 'zod'
import type { PlaceKind } from './schema.js'

const text = z.string().nullish()
const num = z.number().nullish()

const ContactSchema = z
  .object({
    name: text,
    phone: text,
    email: text,
    website: text
  })
  .loose()

/**
 * One listing, using RentCast's field names (camelCase) so the client can pass records through
 * unchanged. Every field except `id` may be missing or null: the core treats a missing value as
 * unknown, never as a match or a miss. Unknown extra fields are kept.
 */
export const ListingSchema = z
  .object({
    /** Stable listing id from the source. Homes are deduplicated by it. */
    id: z.string().min(1),
    formattedAddress: text,
    addressLine1: text,
    addressLine2: text,
    city: text,
    state: text,
    zipCode: text,
    county: text,
    latitude: num,
    longitude: num,
    /** One of PROPERTY_TYPES when the source knows it. */
    propertyType: text,
    bedrooms: num,
    bathrooms: num,
    /** Interior living area in square feet. */
    squareFootage: num,
    /** Lot size in square feet. */
    lotSize: num,
    yearBuilt: num,
    /** Monthly HOA fee in US dollars. */
    hoa: z.object({ fee: num }).loose().nullish(),
    /** e.g. "Active" or "Inactive". */
    status: text,
    /** Asking price, or monthly rent for rentals, in US dollars. */
    price: num,
    /** RentCast's listing kind, e.g. "Standard" or "New Construction" (not sale/rent). */
    listingType: text,
    listedDate: text,
    removedDate: text,
    createdDate: text,
    lastSeenDate: text,
    daysOnMarket: num,
    mlsName: text,
    mlsNumber: text,
    listingAgent: ContactSchema.nullish(),
    listingOffice: ContactSchema.nullish(),
    /** Price and status history keyed by date, as the source sends it. */
    history: z.record(z.string(), z.unknown()).nullish()
  })
  .loose()
export type Listing = z.output<typeof ListingSchema>

/**
 * A circle the search covers, from the town planner (src/places). When areas are given, the
 * location filter keeps homes inside any of them instead of matching city names, because listings
 * often carry a mailing city that differs from the town the user named.
 */
export interface SearchArea {
  latitude: number
  longitude: number
  radius_miles: number
  /** Human label, e.g. "Hamilton, NJ (Mercer County)". */
  label?: string
}

/**
 * A town the user named that the search covers with a circle (src/search/locations.ts). Used to
 * tell a home whose listing gives one of these towns as its city from one whose listing gives a
 * nearby city, and to drop homes listed in another state. Set only when every location of the
 * search is such a town (no ZIP, point or explicit radius).
 */
export interface NamedTown {
  /** The town's name without its type word: "Berkeley", "Hamilton". */
  name: string
  /** Other names the town list gives it ("Ventura" for "San Buenaventura"). */
  aliases?: readonly string[]
  /** Two-letter state code. */
  state: string
  /** The town's centre, as used for its search circle. */
  latitude: number
  longitude: number
}

/** The nearest place of one kind to a home. */
export interface NearestPlace {
  /** Straight-line distance in miles. */
  miles: number
  name?: string | null
}

/** How quiet the home's street is, from OpenStreetMap road data. */
export interface QuietStreetMeasure {
  /** The enrichment's verdict: true when the home is on a quiet street. */
  quiet: boolean
  /** OpenStreetMap highway class of the nearest road, e.g. "residential" or "primary". */
  roadClass: string | null
  /** Straight-line distance in miles to the nearest major road, when known. */
  milesToMajorRoad: number | null
}

/** Everything enrichment measured for one home. */
export interface HomeEnrichment {
  /**
   * Nearest place per kind. `null` means enrichment looked and found none within its search
   * radius (the criterion is not met). A missing key means the kind was not measured (unknown).
   */
  nearest?: Partial<Record<PlaceKind, NearestPlace | null>>
  /** `null` or missing means not measured for this home (unknown). */
  quietStreet?: QuietStreetMeasure | null
}

/** The enrichment sources a search can depend on: each place kind, plus the quiet-street check. */
export type EnrichmentKey = PlaceKind | 'quiet_street'

/**
 * Enrichment results for a search. When enrichment is not passed at all, or a key has a failure,
 * the criteria that need it move to "unverified" with the reason, instead of being scored.
 */
export interface EnrichmentData {
  /** Per-home measurements, keyed by listing id. */
  homes: ReadonlyMap<string, HomeEnrichment>
  /** Enrichment that failed for the whole search, with a short reason (e.g. "map data timed out"). */
  failures?: Partial<Record<EnrichmentKey, string>>
  /** Credit for the map data (OpenStreetMap), when it is real. Must be shown wherever it is used. */
  source?: MapDataSource
}

/** Attribution for real map data, e.g. "© OpenStreetMap contributors" under the ODbL. */
export interface MapDataSource {
  name: string
  attribution: string
  license: string
  url: string
  /** Date of the map data (YYYY-MM-DD), when known. */
  data_date?: string
  /** What the map data is and how old, such as "OpenStreetMap data from 2026-12-13". */
  description?: string
}

/** Facts about where the listings came from. Copied into the output. */
export interface SourceInfo {
  /** True when every listing came from the cache. */
  fromCache: boolean
  /** True when the source returned a full page, so more homes may exist than were seen. */
  capped: boolean
  /** ISO 8601 time the listing data was fetched, or null when unknown. */
  dataAsOf: string | null
  /** True when the spend cap was hit and only cached data was used. */
  spendCapReached: boolean
  /** Short notices to pass on to the user, e.g. "Showing cached results: the daily request limit was reached." */
  notices?: string[]
  /** True when the listings service did not answer for part of the area, so the results leave some out. */
  partial?: boolean
}
