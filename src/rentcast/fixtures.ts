import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { BUNDLED_FIXTURES_DIR } from '../config.js'
import { LISTING_KINDS, normalizeQuery, queryKey, type ListingQuery, type ListingQueryInput, type NumericFilter } from './query.js'
import { listingArraySchema, type RentCastListing } from './schema.js'
import type { ListingSearchResult, ListingSource } from './source.js'

// Fixture files (fixtures/rentcast/ by default, or the FIXTURES_DIR setting): one RentCast response each, either synthetic (built by
// scripts/generate-synthetic-fixtures.ts from the documented schema) or recorded by
// scripts/record-fixtures.ts. FixtureListingSource answers any query from them by applying
// RentCast's documented filters locally, so tests and evals run with no network and no spend.

/** The bundled fixtures directory. The configured one is `Config.fixturesDir`. */
export const FIXTURES_DIR = BUNDLED_FIXTURES_DIR

export const fixtureFileSchema = z.object({
  /** True for generated data. Synthetic homes, people and offices are made up. */
  synthetic: z.boolean(),
  name: z.string().regex(/^[a-z0-9-]+$/),
  description: z.string(),
  kind: z.enum(LISTING_KINDS),
  /** The query, in this repo's terms (src/rentcast/query.ts). */
  query: z.unknown(),
  /** Endpoint and query string as sent (or as it would be sent) to RentCast. */
  queryKey: z.string(),
  recordedAt: z.string(),
  response: z.object({
    status: z.number().int(),
    headers: z.record(z.string(), z.string()),
    body: listingArraySchema
  })
})
export type FixtureFile = z.infer<typeof fixtureFileSchema>

export function loadFixtureFile(file: string): FixtureFile {
  const fixture = fixtureFileSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')))
  const expectedKey = queryKey(normalizeQuery(fixture.query as ListingQueryInput))
  if (expectedKey !== fixture.queryKey) {
    throw new Error(`${path.basename(file)}: queryKey does not match its query (expected ${expectedKey})`)
  }
  return fixture
}

export function loadFixtures(dir: string = FIXTURES_DIR): FixtureFile[] {
  if (!fs.existsSync(dir)) throw new Error(`Fixtures directory not found: ${dir} (check FIXTURES_DIR)`)
  return fs.readdirSync(dir)
    .filter(name => name.endsWith('.json'))
    .sort()
    .map(name => loadFixtureFile(path.join(dir, name)))
}

const EARTH_RADIUS_MILES = 3958.8

/** Great-circle distance in miles. */
export function haversineMiles(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180
  const dLat = rad(lat2 - lat1)
  const dLon = rad(lon2 - lon1)
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(a)))
}

function passesFilter(value: number | null | undefined, filter: NumericFilter | undefined): boolean {
  if (!filter) return true
  if (value === null || value === undefined) return false
  if ('values' in filter) return filter.values.includes(value)
  return (filter.min === undefined || value >= filter.min) && (filter.max === undefined || value <= filter.max)
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.floor((Date.parse(toIso) - Date.parse(fromIso)) / 86_400_000)
}

/** Whether one listing matches a query, the way RentCast documents its filters. */
export function listingMatches(listing: RentCastListing, q: ListingQuery, asOf: string): boolean {
  const loc = q.location
  if (loc.kind === 'city' && (listing.city !== loc.city || listing.state !== loc.state)) return false
  if (loc.kind === 'zip' && listing.zipCode !== loc.zipCode) return false
  if (loc.kind === 'radius') {
    if (listing.latitude == null || listing.longitude == null) return false
    if (haversineMiles(loc.latitude, loc.longitude, listing.latitude, listing.longitude) > loc.radiusMiles) return false
  }
  if ((listing.status ?? 'Active') !== q.status) return false
  if (q.propertyTypes && !q.propertyTypes.includes(listing.propertyType as never)) return false
  if (!passesFilter(listing.price, q.price)) return false
  if (!passesFilter(listing.bedrooms, q.bedrooms)) return false
  if (!passesFilter(listing.bathrooms, q.bathrooms)) return false
  if (!passesFilter(listing.squareFootage, q.squareFootage)) return false
  if (!passesFilter(listing.lotSize, q.lotSize)) return false
  if (!passesFilter(listing.yearBuilt, q.yearBuilt)) return false
  if (q.daysOld) {
    const days = listing.listedDate ? daysBetween(listing.listedDate, asOf) : listing.daysOnMarket
    if (days == null) return false
    if (q.daysOld.min !== undefined && days < q.daysOld.min) return false
    if (q.daysOld.max !== undefined && days > q.daysOld.max) return false
  }
  return true
}

/**
 * Answers queries from fixture files, with no network and no ledger. Listings of the right kind
 * from every fixture are pooled (de-duplicated by id), filtered as RentCast would, sorted by
 * lastSeenDate (newest first, as RentCast does) and paged with offset and limit.
 */
export class FixtureListingSource implements ListingSource {
  readonly fixtures: FixtureFile[]

  constructor(fixtures: FixtureFile[] = loadFixtures()) {
    this.fixtures = fixtures
  }

  async search(input: ListingQueryInput): Promise<ListingSearchResult> {
    const query = normalizeQuery(input)
    const pool = new Map<string, { listing: RentCastListing, asOf: string }>()
    for (const fixture of this.fixtures) {
      if (fixture.kind !== query.kind) continue
      for (const listing of fixture.response.body) {
        if (!pool.has(listing.id)) pool.set(listing.id, { listing, asOf: fixture.recordedAt })
      }
    }
    const matches = [...pool.values()].filter(({ listing, asOf }) => listingMatches(listing, query, asOf))
    matches.sort((a, b) => (b.listing.lastSeenDate ?? '').localeCompare(a.listing.lastSeenDate ?? ''))
    const page = matches.slice(query.offset, query.offset + query.limit)
    const dates = page.map(m => m.asOf).sort()
    return {
      query,
      queryKey: queryKey(query),
      listings: page.map(m => m.listing),
      source: 'fixture',
      dataAsOf: dates[0] ?? null,
      fullPage: page.length >= query.limit,
      totalCount: matches.length,
      refused: null,
      error: null,
      budget: null
    }
  }
}
