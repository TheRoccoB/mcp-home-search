// The long-lived parts of the server, built once per process and shared by every request: the
// listings source, the lookup used for home details, and the enrichment provider. They hold caches
// and spend ledgers, never anything about a user's search, so nothing from one search reaches the
// next. (The MCP server object itself is still built fresh for every request.)
import type { Config } from '../config.js'
import type { Listing } from '../core/index.js'
import { PlacesDb } from '../enrich/index.js'
import {
  FixtureListingSource,
  RentCastClient,
  loadFixtures,
  type FixtureFile,
  type ListingSource
} from '../rentcast/index.js'
import type { RequestLedger } from '../rentcast/index.js'
import { HomePhotos, type HomePhotosOptions, type PhotoService } from '../photos/index.js'
import type { MapDataInfo } from '../stats/monitor.js'
import { UsageLog } from '../stats/usage.js'
import { Storage } from '../storage/index.js'
import { PlacesEnrichmentProvider, SyntheticEnrichmentProvider, type EnrichmentProvider } from './enrichment.js'

export type DataMode = Config['dataMode']

export interface FoundListing {
  listing: Listing
  /** When the data was fetched (ISO 8601), or null when unknown. */
  dataAsOf: string | null
}

/** Finds one listing by id without spending a paid request. */
export interface ListingLookup {
  find(id: string): FoundListing | null
}

export interface AppServices {
  dataMode: DataMode
  listings: ListingSource
  lookup: ListingLookup
  enrichment: EnrichmentProvider
  /** True when the listings themselves are made up (synthetic fixtures). */
  syntheticListings: boolean
  /** Areas the fixtures cover, for a hint when a fixtures-mode search finds nothing. */
  coverage: string[]
  /** The STREET_VIEW_ENABLED flag. */
  streetViewEnabled: boolean
  /**
   * Origin the widget loads home images from (this server's /img/home/:id and /img/streetview/:id
   * routes). Set only when photos or Street View are on and PUBLIC_BASE_URL is known; null means
   * every home shows a placeholder.
   */
  imageBaseUrl: string | null
  /** Home photos from a web image search (HOME_PHOTOS_ENABLED, live mode only); unset when off. */
  photos?: PhotoService
  /** Tile URL template for the widget's map ({z}/{x}/{y}); null or unset means no map. */
  mapTileUrl?: string | null
  /** Daily usage totals for /stats (no personal data). Optional so hand-built services can skip it. */
  usage?: UsageLog
  /** The RentCast request ledger, in live mode only. */
  ledger?: RequestLedger
  /** Live mode: what the places file covers, or null without one (for the usage monitor). */
  mapData?: MapDataInfo | null
  close(): void
}

/** Where the widget may load images from: this server, but only while photos or Street View are on. */
export function imageBaseUrlFor(config: Pick<Config, 'streetView' | 'photos' | 'publicBaseUrl'>): string | null {
  return (config.streetView.enabled || config.photos.enabled) && config.publicBaseUrl ? config.publicBaseUrl : null
}

export interface MediaOptions {
  streetViewEnabled: boolean
  imageBaseUrl: string | null
  mapTileUrl?: string | null
}

const MEDIA_OFF: MediaOptions = { streetViewEnabled: false, imageBaseUrl: null }

/** Short description of the area a fixture covers, e.g. "Seattle, WA (for sale)". */
export function fixtureCoverage(f: FixtureFile): string {
  const kind = f.kind === 'sale' ? 'for sale' : 'for rent'
  const q = f.query as { location?: { kind?: string, city?: string, state?: string } }
  if (q.location?.kind === 'city' && q.location.city && q.location.state) return `${q.location.city}, ${q.location.state} (${kind})`
  const counts = new Map<string, number>()
  for (const l of f.response.body) {
    if (l.city && l.state) counts.set(`${l.city}, ${l.state}`, (counts.get(`${l.city}, ${l.state}`) ?? 0) + 1)
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c]) => c)
  return `around ${top.join(' / ')} (${kind})`
}

export function fixtureServices(fixtures: FixtureFile[] = loadFixtures(), media: MediaOptions = MEDIA_OFF): AppServices {
  const byId = new Map<string, FoundListing>()
  for (const f of fixtures) {
    for (const listing of f.response.body) {
      if (!byId.has(listing.id)) byId.set(listing.id, { listing, dataAsOf: f.recordedAt })
    }
  }
  // Fixtures mode keeps no files: its usage totals live in memory until the process stops.
  const usageStorage = Storage.openInMemory()
  const usage = new UsageLog(usageStorage)
  return {
    dataMode: 'fixtures',
    usage,
    listings: new FixtureListingSource(fixtures),
    lookup: { find: id => byId.get(id) ?? null },
    enrichment: new SyntheticEnrichmentProvider(),
    syntheticListings: fixtures.some(f => f.synthetic),
    coverage: fixtures.map(fixtureCoverage),
    streetViewEnabled: media.streetViewEnabled,
    imageBaseUrl: media.imageBaseUrl,
    mapTileUrl: media.mapTileUrl ?? null,
    close: () => {
      usage.flushRateLimited()
      usageStorage.close()
    }
  }
}

export interface LiveServiceOptions {
  storage?: Storage
  /** Injected in tests; defaults to the global fetch. */
  fetch?: typeof fetch
  /** Test overrides for the photo lookups (time budget, clock). */
  photos?: Pick<HomePhotosOptions, 'budgetMs' | 'now'>
  /** The places file, already open (tests); `null` means none. Default: config.placesFile, if present. */
  places?: PlacesDb | null
}

export function liveServices(config: Config, options: LiveServiceOptions = {}): AppServices {
  const storage = options.storage ?? Storage.openInDataDir(config.dataDir)
  const client = new RentCastClient({ config: config.rentcast, storage, ...(options.fetch ? { fetch: options.fetch } : {}) })
  // The places file is opened once per process, read-only: replacing it needs a restart.
  const places = options.places !== undefined ? options.places : PlacesDb.openIfPresent(config.placesFile)
  if (options.places === undefined) {
    if (places) console.log(`[places] ${config.placesFile}: ${places.meta.region ?? 'region unknown'}, OpenStreetMap data from ${places.meta.osmDataDate ?? 'an unknown date'}`)
    else console.error(`[places] no places file at ${config.placesFile}: map criteria will be "not verified"`)
  }
  // Photos only with everything they need (loadConfig already refuses to start without it).
  const photos = config.photos.enabled && config.photos.apiKey && config.publicBaseUrl
    ? new HomePhotos({ ...options.photos, config: config.photos, storage, ...(options.fetch ? { fetch: options.fetch } : {}) })
    : undefined
  const usage = new UsageLog(storage)
  return {
    dataMode: 'live',
    usage,
    ledger: client.ledger,
    mapData: places
      ? { coverage: places.meta.coverage, dataDate: places.meta.osmDataDate, schoolsNationwide: places.meta.schoolsNationwide }
      : null,
    listings: client,
    lookup: {
      find: (id) => {
        const hit = client.cache.findListing(id)
        return hit ? { listing: hit.listing, dataAsOf: hit.fetchedAt } : null
      }
    },
    enrichment: new PlacesEnrichmentProvider(places),
    syntheticListings: false,
    coverage: [],
    streetViewEnabled: config.streetView.enabled,
    imageBaseUrl: imageBaseUrlFor(config),
    mapTileUrl: config.mapTileUrl,
    ...(photos ? { photos } : {}),
    close: () => {
      // Photos first: background lookups stop before the storage they write to closes.
      photos?.close()
      usage.flushRateLimited()
      if (!options.storage) storage.close()
      if (options.places === undefined) places?.close()
    }
  }
}

/** Builds the services the config asks for. */
export function createServices(config: Config): AppServices {
  return config.dataMode === 'live'
    ? liveServices(config)
    : fixtureServices(loadFixtures(config.fixturesDir), {
        streetViewEnabled: config.streetView.enabled,
        imageBaseUrl: imageBaseUrlFor(config),
        mapTileUrl: config.mapTileUrl
      })
}
