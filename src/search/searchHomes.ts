// The search_homes flow: screen for fair housing, plan the locations, fetch listings (from the
// cache, RentCast or fixtures), measure what enrichment needs, then hand everything to the pure
// core (runSearch) for filtering, scoring, the funnel and the criteria report. Every call is
// complete on its own: nothing about one search is kept for the next.
import { z } from 'zod'
import {
  SearchHomesOutputSchema,
  applyHardFilters,
  classifyCriteria,
  dedupeListings,
  enrichmentNeeds,
  normalizeCriteria,
  rankHomes,
  runSearch,
  scoreHomes,
  type EnrichmentData,
  type Listing,
  type MapDataSource,
  type NormalizedCriteria,
  type SearchArea,
  type SearchHomesInput,
  type SourceInfo
} from '../core/index.js'
import type { ListingSearchResult } from '../rentcast/index.js'
import { MapDataSourceSchema } from './enrichment.js'
import { freeTextReason, screenSearch } from './fairHousing.js'
import { planLocations } from './locations.js'
import { buildListingQueries } from './queries.js'
import type { AppServices } from './services.js'
import { homeImage, photosSearchUrl, type HomeImage } from './media.js'

export const SEARCH_STATUSES = ['ok', 'refused', 'needs_clarification'] as const
export const SEARCH_REASONS = [
  'protected_characteristic',
  'family_suitability',
  'location'
] as const

const LocationCandidateTypeNote = 'The town\'s type, e.g. "township" or "borough". When two candidates share a county, `city` already includes it (e.g. "Chester township"): pass `city` as given.'

const LocationCandidateSchema = z.object({
  label: z.string(),
  city: z.string(),
  state: z.string(),
  county: z.string().nullable(),
  type: z.string().nullable().describe(LocationCandidateTypeNote)
})

export const LocationProblemSchema = z.object({
  input: z.string(),
  problem: z.enum(['ambiguous', 'not_found', 'invalid']),
  message: z.string(),
  candidates: z.array(LocationCandidateSchema).describe('Towns the user may have meant. Search again with the chosen city, state and county.')
})

/**
 * search_homes' structuredContent. On status "ok" every search field is present; on "refused" or
 * "needs_clarification" only `message` (and `location_problems` for unclear towns) is.
 */
export const SearchHomesToolOutputSchema = z.object({
  status: z.enum(SEARCH_STATUSES).describe('"ok": results below. "refused" or "needs_clarification": relay `message` to the user; nothing was searched.'),
  reason: z.enum(SEARCH_REASONS).optional().describe('Why the search was refused or needs clarifying.'),
  message: z.string().optional().describe('For "refused" and "needs_clarification": what to tell or ask the user.'),
  location_problems: z.array(LocationProblemSchema).optional(),
  synthetic_data: z.boolean().describe('True when the listings or measurements are made up for development. Tell the user if so.'),
  map_data_source: MapDataSourceSchema.optional(),
  ...SearchHomesOutputSchema.partial().shape
})
export type SearchHomesToolOutput = z.output<typeof SearchHomesToolOutputSchema>

/** Key under the tool result's `_meta` for data only the widget uses. */
export const WIDGET_META_KEY = 'homes/widget'

export interface SearchWidgetHome {
  id: string
  latitude: number | null
  longitude: number | null
  image: HomeImage
  photos_url: string | null
}

export interface SearchWidgetMeta {
  view: 'search'
  data_mode: AppServices['dataMode']
  synthetic_data: boolean
  listing_type: 'sale' | 'rent' | null
  areas: SearchArea[]
  homes: SearchWidgetHome[]
  /** Attribution to show next to distances, place names and street checks; null when none were real. */
  map_source: MapDataSource | null
  /** The map's tile URL template and the credit its provider asks for; null means no map. */
  map: WidgetMap | null
}

export interface WidgetMap {
  tile_url: string
  credit: string
  credit_url: string
}

/** Map settings for the widget. The credit is OpenStreetMap's, whose tiles and data every supported tile server draws from. */
export function widgetMap(services: Pick<AppServices, 'mapTileUrl'>): WidgetMap | null {
  if (!services.mapTileUrl) return null
  return { tile_url: services.mapTileUrl, credit: '© OpenStreetMap contributors', credit_url: 'https://www.openstreetmap.org/copyright' }
}

export interface SearchHomesResult {
  structuredContent: SearchHomesToolOutput
  meta: SearchWidgetMeta
}

/** Facts about the fetch for the core, and the notices the user should hear. */
export function summarizeSources(results: readonly ListingSearchResult[]): SourceInfo {
  const notices: string[] = []
  const stale = results.filter(r => r.source === 'stale-cache')
  if (stale.length > 0) {
    const oldest = stale.map(r => r.dataAsOf).filter((d): d is string => d !== null).sort()[0]
    notices.push(`Some listings come from a saved copy${oldest ? ` from ${oldest.slice(0, 10)}` : ''}, because new listing data could not be fetched just now.`)
  }
  const capReached = results.some(r => r.refused?.reason === 'monthly-cap' || r.refused?.reason === 'daily-cap')
  if (capReached) notices.push('This server has used its listing-request allowance for now, so only saved listings could be searched.')
  if (results.some(r => r.source === 'none' && (r.refused?.reason === 'disabled' || r.refused?.reason === 'no-api-key'))) {
    notices.push('Live listing search is turned off on this server, so no new listings could be fetched.')
  }
  if (results.some(r => r.source === 'none' && r.error !== null)) {
    notices.push('The listings service did not answer for part of this search; try again in a few minutes.')
  }
  const dates = results.map(r => r.dataAsOf).filter((d): d is string => d !== null).sort()
  return {
    fromCache: results.length > 0 && results.every(r => r.source === 'cache' || r.source === 'stale-cache'),
    capped: results.some(r => r.fullPage),
    dataAsOf: dates[0] ?? null,
    spendCapReached: capReached,
    notices
  }
}

function syntheticNotice(services: AppServices): string | undefined {
  if (services.syntheticListings) {
    return 'Development data: these listings and their map measurements are made up. They are not real homes.'
  }
  if (services.enrichment.synthetic) return 'Development data: distances and street checks are made up.'
  return undefined
}

function emptyMeta(services: AppServices, synthetic: boolean, listingType: 'sale' | 'rent' | null): SearchWidgetMeta {
  return { view: 'search', data_mode: services.dataMode, synthetic_data: synthetic, listing_type: listingType, areas: [], homes: [], map_source: null, map: null }
}

function widgetHome(l: Listing, services: AppServices): SearchWidgetHome {
  return {
    id: l.id,
    latitude: l.latitude ?? null,
    longitude: l.longitude ?? null,
    image: homeImage(services, l),
    photos_url: services.syntheticListings ? null : photosSearchUrl(l)
  }
}

/** Map checks run on at most this many homes per search: the best ones, in the order returned. */
export const ENRICH_MAX_HOMES = 50

export interface SearchOptions {
  /** The MCP request's abort signal: when the client gives up, map checks stop early. */
  signal?: AbortSignal
}

/** Runs one complete search. Throws only for input that fails validation. */
export async function searchHomes(services: AppServices, input: SearchHomesInput, options: SearchOptions = {}): Promise<SearchHomesResult> {
  const criteria: NormalizedCriteria = normalizeCriteria(input)
  const synthetic = services.syntheticListings || services.enrichment.synthetic

  const screen = screenSearch(criteria)
  if (screen) {
    services.usage?.record({ outcome: screen.status, fetches: [], unverified: [] })
    return {
      structuredContent: { status: screen.status, reason: screen.reason, message: screen.message, synthetic_data: synthetic },
      meta: emptyMeta(services, synthetic, criteria.listing_type)
    }
  }

  const locationPlan = planLocations(criteria.locations)
  if (locationPlan.status === 'needs_clarification') {
    services.usage?.record({ outcome: 'needs_clarification', fetches: [], unverified: [] })
    return {
      structuredContent: {
        status: 'needs_clarification',
        reason: 'location',
        message: locationPlan.message,
        location_problems: locationPlan.problems,
        synthetic_data: synthetic
      },
      meta: emptyMeta(services, synthetic, criteria.listing_type)
    }
  }

  const { queries, remoteCriteria } = buildListingQueries(criteria, locationPlan.searches)
  // The listings source only saw the wider circles; which homes are in the named towns is decided here.
  if (locationPlan.townsCheckedLocally) remoteCriteria.delete('location')
  const results = await Promise.all(queries.map(q => services.listings.search(q)))
  const listings = dedupeListings(results.flatMap(r => r.listings as Listing[]))
  const source = summarizeSources(results)
  const areas = locationPlan.areas

  // Measure enrichment only for homes that pass every hard filter.
  const needs = enrichmentNeeds(criteria)
  let enrichment: EnrichmentData | undefined
  if (needs.placeKinds.length > 0 || needs.quietStreet) {
    const plan = classifyCriteria(criteria, { remoteCriteria, areas })
    const { kept, unknownByHome } = applyHardFilters(listings, plan.hard)
    // Best first by everything known before the map checks, in the order the results will use, so
    // the homes the user sees are the ones measured when there are more than ENRICH_MAX_HOMES.
    const bestFirst = rankHomes(scoreHomes(kept, plan, criteria, undefined, unknownByHome), criteria.sort).map(h => h.listing)
    const near = [...(criteria.near ?? []), ...(criteria.nice_to_have?.near ?? [])].map(n => ({ kind: n.kind, maxMiles: n.max_miles }))
    enrichment = await services.enrichment.measure(bestFirst, { near, quietStreet: needs.quietStreet }, {
      maxHomes: ENRICH_MAX_HOMES,
      ...(options.signal ? { signal: options.signal } : {})
    })
  }

  const notices = [...locationPlan.notices, ...(source.notices ?? [])]
  const note = syntheticNotice(services)
  if (note) notices.unshift(note)
  if (services.dataMode === 'fixtures' && listings.length === 0 && services.coverage.length > 0) {
    notices.push(`Development data covers only: ${services.coverage.join('; ')}.`)
  }

  const run = runSearch({
    criteria,
    listings,
    ...(areas ? { areas } : {}),
    ...(enrichment ? { enrichment } : {}),
    source: { ...source, notices },
    remoteCriteria,
    freeTextReason
  })

  services.usage?.record({
    outcome: 'ok',
    fetches: results.map(r => r.source),
    unverified: run.output.criteria_report.unverified.map(u => ({ label: u.label, freeText: u.id.includes('other:') }))
  })

  // Photo lookups for the homes being returned, within a short time budget; a home whose lookup
  // is still running shows the placeholder now and its photo on a later search. Never throws.
  if (services.photos && !services.syntheticListings) await services.photos.prepare(run.listings)

  const mapSource = enrichment?.source ?? null
  return {
    structuredContent: { status: 'ok', synthetic_data: synthetic, ...(mapSource ? { map_data_source: mapSource } : {}), ...run.output },
    meta: {
      view: 'search',
      data_mode: services.dataMode,
      synthetic_data: synthetic,
      listing_type: criteria.listing_type,
      areas: areas ?? [],
      homes: run.listings.map(l => widgetHome(l, services)),
      map_source: mapSource,
      map: widgetMap(services)
    }
  }
}
