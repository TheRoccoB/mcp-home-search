// Integration wiring between packages that were built on separate branches: town lookup before a
// paid search, the enrichment call site (abort signal, best 50 homes, failure wording, OpenStreetMap
// credit). No network: listings come from the synthetic fixtures, map data from stubs.
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { describe, expect, it } from 'vitest'
import type { EnrichmentData, Listing, SearchHomesInput } from '../../../src/core/index.js'
import { OSM_SOURCE } from '../../../src/enrich/index.js'
import type { ListingSource } from '../../../src/rentcast/index.js'
import {
  ENRICH_MAX_HOMES,
  OverpassEnrichmentProvider,
  failureReason,
  fixtureServices,
  getHomeDetails,
  planLocations,
  searchHomes,
  toEnrichmentData,
  type AppServices,
  type EnrichmentProvider,
  type EnrichmentRequest,
  type MeasureOptions,
  type SearchWidgetMeta
} from '../../../src/search/index.js'
import { WIDGET_META_KEY } from '../../../src/search/index.js'
import { buildMcpServer } from '../../../src/server.js'
import { testClient } from '../../helpers/overpassReplay.js'

const base = { listing_type: 'sale' as const, mentioned_protected_characteristics: [] as string[] }

/** Fixture services whose listings source counts searches, to prove nothing was fetched. */
function countingServices(): { services: AppServices, searches: () => number } {
  const services = fixtureServices()
  let n = 0
  const inner = services.listings
  const listings: ListingSource = {
    search: async (q) => {
      n++
      return inner.search(q)
    }
  }
  return { services: { ...services, listings }, searches: () => n }
}

describe('one town on its own goes through the town list before any request', () => {
  it('asks which Franklin, NJ is meant, and fetches nothing', async () => {
    const plan = planLocations([{ city: 'Franklin', state: 'NJ' }])
    expect(plan.status).toBe('needs_clarification')
    const { services, searches } = countingServices()
    const out = (await searchHomes(services, { ...base, locations: [{ city: 'Franklin', state: 'NJ' }] })).structuredContent
    expect(out.status).toBe('needs_clarification')
    expect(out.reason).toBe('location')
    expect(out.location_problems?.[0]?.candidates.map(c => c.county)).toEqual(expect.arrayContaining(['Somerset', 'Sussex']))
    expect(searches()).toBe(0)
  })

  it('asks about an unknown town instead of searching on a guess', async () => {
    const { services, searches } = countingServices()
    const out = (await searchHomes(services, { ...base, locations: [{ city: 'Nowheresvillezz', state: 'NJ' }] })).structuredContent
    expect(out.status).toBe('needs_clarification')
    expect(out.location_problems?.[0]?.problem).toBe('not_found')
    expect(searches()).toBe(0)
  })

  it('still sends a town that resolves as a city request, spelled as listings spell it', () => {
    expect(planLocations([{ city: 'seattle', state: 'WA' }])).toMatchObject({ status: 'planned', searches: [{ kind: 'city', city: 'Seattle', state: 'WA' }] })
    // The town list calls it "Boise City"; listings say "Boise".
    expect(planLocations([{ city: 'Boise', state: 'ID' }])).toMatchObject({ status: 'planned', searches: [{ kind: 'city', city: 'Boise', state: 'ID' }] })
  })

  it('puts the type in the name to retry with when two candidates share a county, so the retry resolves', () => {
    const plan = planLocations([{ city: 'Chester', state: 'NJ' }])
    if (plan.status !== 'needs_clarification') throw new Error('expected a question')
    const candidates = plan.problems[0]?.candidates ?? []
    const morris = candidates.filter(c => c.county === 'Morris')
    expect(morris.map(c => c.city).sort()).toEqual(['Chester borough', 'Chester township'])
    expect(morris.every(c => c.type !== null)).toBe(true)
    for (const c of morris) {
      const retry = planLocations([{ city: c.city, state: c.state, county: c.county ?? undefined }])
      expect(retry.status).toBe('planned')
    }
    expect(plan.message).toMatch(/city and county exactly as listed/)
  })

  it('tells the user when the resolver ignored part of the place (an old Connecticut county)', () => {
    const plan = planLocations([{ city: 'Greenwich', state: 'CT', county: 'Fairfield' }])
    if (plan.status !== 'planned') throw new Error(plan.message)
    expect(plan.notices.join(' ')).toMatch(/Connecticut replaced its counties/)
  })
})

/** Records what the search hands the enrichment provider, and answers like OpenStreetMap would. */
class RecordingProvider implements EnrichmentProvider {
  readonly synthetic = false
  calls: Array<{ ids: string[], prices: Array<number | null | undefined>, options: MeasureOptions | undefined }> = []
  constructor(private readonly answer: (listings: readonly Listing[]) => EnrichmentData) {}
  async measure(listings: readonly Listing[], _request: EnrichmentRequest, options?: MeasureOptions): Promise<EnrichmentData> {
    this.calls.push({ ids: listings.map(l => l.id), prices: listings.map(l => l.price), options })
    return this.answer(listings)
  }
}

const parkSearch: SearchHomesInput = {
  ...base,
  locations: [{ city: 'Seattle', state: 'WA' }],
  near: [{ kind: 'park', max_miles: 1 }],
  sort: 'price_asc'
}

describe('enrichment call site', () => {
  it('measures at most the best 50 kept homes, best first, with the request signal', async () => {
    const provider = new RecordingProvider(() => ({ homes: new Map(), source: { ...OSM_SOURCE } }))
    const services = { ...fixtureServices(), enrichment: provider }
    const signal = new AbortController().signal
    await searchHomes(services, parkSearch, { signal })
    const call = provider.calls[0]!
    expect(call.options?.maxHomes).toBe(ENRICH_MAX_HOMES)
    expect(ENRICH_MAX_HOMES).toBe(50)
    expect(call.options?.signal).toBe(signal)
    // Best first in the order the results use (cheapest first here).
    const prices = call.prices.filter((p): p is number => typeof p === 'number')
    expect(prices).toEqual([...prices].sort((a, b) => a - b))
  })

  it('carries the OpenStreetMap credit into the tool output and the widget data', async () => {
    const provider = new RecordingProvider(listings => ({
      homes: new Map(listings.map(l => [l.id, { nearest: { park: { miles: 0.3, name: 'Example Park' } } }])),
      source: { ...OSM_SOURCE }
    }))
    const services = { ...fixtureServices(), enrichment: provider }
    const out = await searchHomes(services, parkSearch)
    expect(out.structuredContent.map_data_source).toEqual(OSM_SOURCE)
    expect(out.meta.map_source).toEqual(OSM_SOURCE)
    const id = out.structuredContent.homes?.[0]?.id as string
    const details = await getHomeDetails(services, { id })
    expect(details.structuredContent.map_data_source?.attribution).toBe('© OpenStreetMap contributors')
    expect(details.meta.map_source?.url).toBe('https://www.openstreetmap.org/copyright')
  })

  it('gives no OpenStreetMap credit for made-up fixture measurements', async () => {
    const out = await searchHomes(fixtureServices(), parkSearch)
    expect(out.structuredContent.map_data_source).toBeUndefined()
    expect(out.meta.map_source).toBeNull()
  })

  it('passes the MCP request signal from the tool to the search', async () => {
    const provider = new RecordingProvider(() => ({ homes: new Map() }))
    const server = buildMcpServer({ ...fixtureServices(), enrichment: provider })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'wiring-test', version: '0' })
    await server.connect(b)
    await client.connect(a)
    try {
      const r = await client.callTool({ name: 'search_homes', arguments: parkSearch as unknown as Record<string, unknown> })
      expect((r._meta?.[WIDGET_META_KEY] as SearchWidgetMeta).map_source).toBeNull()
    } finally {
      await client.close()
      await server.close()
    }
    expect(provider.calls[0]?.options?.signal).toBeInstanceOf(AbortSignal)
  })

  it('words a capped or timed-out map lookup for the user', () => {
    expect(failureReason('Overpass unavailable (capped): hourly cap of 150 requests reached')).toBe('this server\'s map lookup limit was reached; try again later')
    expect(failureReason('Overpass unavailable (deadline): the time allowed for map checks ran out')).toMatch(/^map checks took too long/)
    expect(failureReason('Overpass unavailable (disabled): off')).toBe('map lookups are turned off on this server')
    expect(failureReason('Overpass unavailable (busy): HTTP 504')).toMatch(/did not answer/)
  })

  it('reports the real client\'s cap and the caller giving up with those words, and keeps the credit', async () => {
    const homes = fixtureServices().listings
    const listings = (await homes.search({ kind: 'sale', location: { kind: 'city', city: 'Seattle', state: 'WA' } } as never)).listings.slice(0, 3) as Listing[]
    const request = { near: [{ kind: 'park' as const, maxMiles: 1 }], quietStreet: true }

    const noFetch: typeof fetch = async () => {
      throw new Error('no request may be sent')
    }
    const capped = new OverpassEnrichmentProvider(testClient({ fetch: noFetch, hourlyCap: 0 }))
    const c = await capped.measure(listings, request)
    expect(c.failures).toEqual({ park: 'this server\'s map lookup limit was reached; try again later', quiet_street: 'this server\'s map lookup limit was reached; try again later' })
    expect(c.source).toEqual(OSM_SOURCE)

    const gaveUp = new AbortController()
    gaveUp.abort()
    const aborted = new OverpassEnrichmentProvider(testClient({ fetch: noFetch }))
    const d = await aborted.measure(listings, request, { signal: gaveUp.signal })
    expect(d.failures?.park).toMatch(/^map checks took too long/)
  })

  it('toEnrichmentData copies the attribution from the report', () => {
    expect(toEnrichmentData({ near: [], queries: 0, source: OSM_SOURCE }).source).toEqual(OSM_SOURCE)
    expect(toEnrichmentData({ near: [], queries: 0 }).source).toBeUndefined()
  })
})
