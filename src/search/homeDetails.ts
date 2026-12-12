// get_home_details: one home by id, with every listing field, its price history, the listing
// agent and office, and what is nearby. The home is looked up in data this server already holds
// (the listings cache, or the fixtures), so it never spends a paid request.
import { z } from 'zod'
import { PLACE_KINDS, PlaceKindSchema, type Listing, type MapDataSource, type PlaceKind } from '../core/index.js'
import { MapDataSourceSchema } from './enrichment.js'
import { homeImage, photosSearchUrl, type HomeImage } from './media.js'
import type { AppServices } from './services.js'

export const DEFAULT_NEARBY_KINDS: PlaceKind[] = ['park', 'grocery', 'transit_stop', 'school']
/** How far around the home nearby places are looked for, in miles. */
export const NEARBY_SEARCH_MILES = 2

export const GetHomeDetailsInputSchema = z.object({
  id: z.string().trim().min(1).max(300).describe('The home\'s `id` exactly as search_homes returned it.'),
  nearby: z.array(PlaceKindSchema).min(1).max(PLACE_KINDS.length).optional()
    .describe(`Kinds of place to measure distances to. Defaults to ${DEFAULT_NEARBY_KINDS.join(', ')}.`)
}).strict()
export type GetHomeDetailsInput = z.input<typeof GetHomeDetailsInputSchema>

const ContactSchema = z.object({
  name: z.string().nullable(),
  phone: z.string().nullable(),
  email: z.string().nullable(),
  website: z.string().nullable()
})

const NearbySchema = z.object({
  kind: PlaceKindSchema,
  miles: z.number().nullable().describe('Straight-line distance to the nearest one, or null.'),
  name: z.string().nullable(),
  status: z.enum(['measured', 'none_nearby', 'unknown']).describe(`"none_nearby": none within ${NEARBY_SEARCH_MILES} miles. "unknown": not measured.`)
})

export const HomeDetailsSchema = z.object({
  id: z.string(),
  address: z.string(),
  city: z.string().nullable(),
  state: z.string().nullable(),
  zip_code: z.string().nullable(),
  county: z.string().nullable(),
  latitude: z.number().nullable(),
  longitude: z.number().nullable(),
  property_type: z.string().nullable(),
  price: z.number().nullable().describe('Asking price, or monthly rent for rentals, in US dollars.'),
  bedrooms: z.number().nullable(),
  bathrooms: z.number().nullable(),
  square_feet: z.number().nullable(),
  lot_size: z.number().nullable().describe('Square feet.'),
  year_built: z.number().nullable(),
  hoa_fee: z.number().nullable().describe('Monthly, US dollars.'),
  status: z.string().nullable(),
  listing_kind: z.string().nullable().describe('e.g. Standard, New Construction, Foreclosure, Short Sale.'),
  listed_date: z.string().nullable(),
  removed_date: z.string().nullable(),
  days_on_market: z.number().nullable(),
  mls_name: z.string().nullable(),
  mls_number: z.string().nullable(),
  price_history: z.array(z.object({
    date: z.string(),
    event: z.string().nullable(),
    price: z.number().nullable(),
    days_on_market: z.number().nullable()
  })).describe('Newest first.'),
  listing_agent: ContactSchema.nullable(),
  listing_office: ContactSchema.nullable(),
  nearby: z.array(NearbySchema),
  quiet_street: z.object({
    quiet: z.boolean(),
    road_class: z.string().nullable(),
    miles_to_major_road: z.number().nullable()
  }).nullable().describe('null when it could not be measured.'),
  data_as_of: z.string().nullable()
})
export type HomeDetails = z.output<typeof HomeDetailsSchema>

export const GetHomeDetailsOutputSchema = z.object({
  status: z.enum(['ok', 'not_found']),
  message: z.string().optional().describe('For "not_found": what to tell the user.'),
  synthetic_data: z.boolean().describe('True when this home is made up for development. Tell the user if so.'),
  home: HomeDetailsSchema.optional(),
  map_data_source: MapDataSourceSchema.optional(),
  notices: z.array(z.string())
})
export type GetHomeDetailsOutput = z.output<typeof GetHomeDetailsOutputSchema>

export interface DetailsWidgetMeta {
  view: 'details'
  synthetic_data: boolean
  image: HomeImage | null
  photos_url: string | null
  /** Attribution to show next to the nearby places and street check; null when they are not real map data. */
  map_source: MapDataSource | null
}

export const NOT_FOUND_MESSAGE
  = 'That home is not in this server\'s recent search results, so its details are not available. '
    + 'Run search_homes again for its area and use an id from the new results.'

type Contact = z.output<typeof ContactSchema>

function contact(c: Listing['listingAgent']): Contact | null {
  if (!c) return null
  const out = { name: c.name ?? null, phone: c.phone ?? null, email: c.email ?? null, website: c.website ?? null }
  return Object.values(out).some(v => v !== null) ? out : null
}

function priceHistory(history: Listing['history']): HomeDetails['price_history'] {
  if (!history) return []
  return Object.entries(history)
    .map(([date, raw]) => {
      const e = (raw ?? {}) as { event?: unknown, price?: unknown, daysOnMarket?: unknown }
      return {
        date,
        event: typeof e.event === 'string' ? e.event : null,
        price: typeof e.price === 'number' ? e.price : null,
        days_on_market: typeof e.daysOnMarket === 'number' ? e.daysOnMarket : null
      }
    })
    .sort((a, b) => b.date.localeCompare(a.date))
}

export interface HomeDetailsResult {
  structuredContent: GetHomeDetailsOutput
  meta: DetailsWidgetMeta
}

export async function getHomeDetails(services: AppServices, input: GetHomeDetailsInput, options: { signal?: AbortSignal } = {}): Promise<HomeDetailsResult> {
  const args = GetHomeDetailsInputSchema.parse(input)
  const synthetic = services.syntheticListings
  const found = services.lookup.find(args.id)
  if (!found) {
    return {
      structuredContent: { status: 'not_found', message: NOT_FOUND_MESSAGE, synthetic_data: synthetic, notices: [] },
      meta: { view: 'details', synthetic_data: synthetic, image: null, photos_url: null, map_source: null }
    }
  }
  const l = found.listing
  const kinds = [...new Set(args.nearby ?? DEFAULT_NEARBY_KINDS)]
  const enrichment = await services.enrichment.measure([l], {
    near: kinds.map(kind => ({ kind, maxMiles: NEARBY_SEARCH_MILES })),
    quietStreet: true
  }, options.signal ? { signal: options.signal } : {})
  const measured = enrichment.homes.get(l.id)
  const notices: string[] = []
  if (synthetic || services.enrichment.synthetic) {
    notices.push('Development data: this home and its map measurements are made up. It is not a real listing.')
  }
  const failed = Object.entries(enrichment.failures ?? {})
  if (failed.length > 0) notices.push(`Some nearby places could not be measured: ${failed[0]?.[1]}.`)

  const nearby = kinds.map((kind) => {
    const n = measured?.nearest
    if (!n || !(kind in n)) return { kind, miles: null, name: null, status: 'unknown' as const }
    const place = n[kind]
    if (!place) return { kind, miles: null, name: null, status: 'none_nearby' as const }
    return { kind, miles: place.miles, name: place.name ?? null, status: 'measured' as const }
  })
  const q = measured?.quietStreet
  const fallbackAddress = [l.city, l.state].filter(Boolean).join(', ')
  const home: HomeDetails = {
    id: l.id,
    address: l.formattedAddress ?? l.addressLine1 ?? (fallbackAddress || 'Address not listed'),
    city: l.city ?? null,
    state: l.state ?? null,
    zip_code: l.zipCode ?? null,
    county: l.county ?? null,
    latitude: l.latitude ?? null,
    longitude: l.longitude ?? null,
    property_type: l.propertyType ?? null,
    price: l.price ?? null,
    bedrooms: l.bedrooms ?? null,
    bathrooms: l.bathrooms ?? null,
    square_feet: l.squareFootage ?? null,
    lot_size: l.lotSize ?? null,
    year_built: l.yearBuilt ?? null,
    hoa_fee: l.hoa?.fee ?? null,
    status: l.status ?? null,
    listing_kind: l.listingType ?? null,
    listed_date: l.listedDate ?? null,
    removed_date: l.removedDate ?? null,
    days_on_market: l.daysOnMarket ?? null,
    mls_name: l.mlsName ?? null,
    mls_number: l.mlsNumber ?? null,
    price_history: priceHistory(l.history),
    listing_agent: contact(l.listingAgent),
    listing_office: contact(l.listingOffice),
    nearby,
    quiet_street: q ? { quiet: q.quiet, road_class: q.roadClass, miles_to_major_road: q.milesToMajorRoad } : null,
    data_as_of: found.dataAsOf
  }
  const mapSource = enrichment.source ?? null
  return {
    structuredContent: { status: 'ok', synthetic_data: synthetic, home, ...(mapSource ? { map_data_source: mapSource } : {}), notices },
    meta: {
      view: 'details',
      synthetic_data: synthetic,
      image: homeImage(services, l),
      photos_url: synthetic ? null : photosSearchUrl(l),
      map_source: mapSource
    }
  }
}
