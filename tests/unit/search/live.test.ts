// Live data mode with every outside service replaced: RentCast answers through an injected fetch
// (fixture data, fake key), and there is no places file, so map criteria must come back as
// "not verified: place data is not installed" rather than failing the search, and no map service
// is ever called (the fetch stub refuses anything but RentCast).
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../../../src/config.js'
import { CAPPED_NOTICE, CAP_REACHED_NOTHING_SAVED_SENTENCE, SOURCE_PAGE_LIMIT, type SearchHomesInput } from '../../../src/core/index.js'
import { RENTCAST_MAX_LIMIT, loadFixtures } from '../../../src/rentcast/index.js'
import { getHomeDetails, liveServices, searchHomes, toEnrichmentData } from '../../../src/search/index.js'
import { Storage } from '../../../src/storage/index.js'

const seattle = loadFixtures().find(f => f.name === 'seattle-wa-sale')!

function setup(env: Record<string, string>) {
  const calls: string[] = []
  const fetchStub: typeof fetch = async (input) => {
    const url = String(input)
    calls.push(url)
    if (!url.startsWith('https://api.rentcast.io/')) throw new Error(`unexpected request to ${url}`)
    return new Response(JSON.stringify(seattle.response.body), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const config = loadConfig({ DATA_MODE: 'live', LOG_MCP_REQUESTS: 'false', ...env })
  const storage = Storage.openInMemory()
  const services = liveServices(config, { storage, fetch: fetchStub })
  return { services, calls, storage }
}

const input: SearchHomesInput = {
  locations: [{ city: 'Seattle', state: 'WA' }],
  listing_type: 'sale',
  bedrooms: { min: 3 },
  near: [{ kind: 'park', max_miles: 0.5 }],
  quiet_street: true,
  mentioned_protected_characteristics: []
}

describe('live data mode', () => {
  it('fetches once, serves the repeat from the cache, and marks map criteria unverified without place data', async () => {
    const { services, calls } = setup({ RENTCAST_ENABLED: 'true', RENTCAST_API_KEY: 'test-key-not-real' })
    const first = (await searchHomes(services, input)).structuredContent
    expect(first.status).toBe('ok')
    expect(first.synthetic_data).toBe(false)
    expect(first.homes?.length).toBeGreaterThan(0)
    expect(first.from_cache).toBe(false)
    expect(calls).toHaveLength(1)
    // Only location, status and the page size go to RentCast; bedrooms is filtered here.
    expect(calls[0]).toBe('https://api.rentcast.io/v1/listings/sale?city=Seattle&state=WA&status=Active&limit=500')
    expect(first.funnel?.hard.find(s => s.id === 'bedrooms')).toMatchObject({ ran_at: 'local' })
    expect(first.funnel?.hard.find(s => s.id === 'bedrooms')?.removed).toBeGreaterThan(0)
    expect(first.criteria_report?.unverified.map(u => [u.id, u.reason])).toEqual([
      ['near:park', 'Could not be measured: place data is not installed on this server'],
      ['quiet_street', 'Could not be measured: place data is not installed on this server']
    ])

    const again = (await searchHomes(services, input)).structuredContent
    expect(calls).toHaveLength(1)
    expect(again.from_cache).toBe(true)

    // Details come from the cached response, without another request.
    const id = first.homes?.[0]?.id as string
    const details = (await getHomeDetails(services, { id })).structuredContent
    expect(details.status).toBe('ok')
    expect(details.home?.id).toBe(id)
    expect(details.home?.nearby.every(n => n.status === 'unknown')).toBe(true)
    expect(calls).toHaveLength(1)
  })

  it('answers a search with different filters in the same area from the cached broad response', async () => {
    const { services, calls } = setup({ RENTCAST_ENABLED: 'true', RENTCAST_API_KEY: 'test-key-not-real' })
    await searchHomes(services, input)
    const other = (await searchHomes(services, { ...input, bedrooms: { min: 2, max: 2 }, property_types: ['Condo'] })).structuredContent
    expect(calls).toHaveLength(1)
    expect(other.from_cache).toBe(true)
    expect(other.homes?.every(h => h.bedrooms === 2 && h.property_type === 'Condo')).toBe(true)
  })

  it('says plainly when a response fills the 500-listing page, without asking for a second page', async () => {
    const body = Array.from({ length: 500 }, (_, i) => ({ ...seattle.response.body[i % seattle.response.body.length]!, id: `full-page-${i}` }))
    const calls: string[] = []
    const fetchStub: typeof fetch = async (url) => {
      calls.push(String(url))
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const config = loadConfig({ DATA_MODE: 'live', LOG_MCP_REQUESTS: 'false', RENTCAST_ENABLED: 'true', RENTCAST_API_KEY: 'test-key-not-real' })
    const services = liveServices(config, { storage: Storage.openInMemory(), fetch: fetchStub })
    const out = (await searchHomes(services, input)).structuredContent
    expect(calls).toHaveLength(1)
    expect(calls[0]).not.toContain('offset')
    expect(out.capped).toBe(true)
    expect(out.funnel?.fetched).toBe(500)
    expect(out.notices).toContain(CAPPED_NOTICE)
    expect(CAPPED_NOTICE).toMatch(/first 500 listings/)
    expect(CAPPED_NOTICE).toMatch(/Narrow the area or the price range/)
    expect(SOURCE_PAGE_LIMIT).toBe(RENTCAST_MAX_LIMIT)
  })

  it('makes no request when RentCast is off, and says so', async () => {
    const { services, calls } = setup({})
    const out = (await searchHomes(services, input)).structuredContent
    expect(calls).toHaveLength(0)
    expect(out.status).toBe('ok')
    expect(out.homes).toEqual([])
    expect(out.notices?.join(' ')).toMatch(/turned off/)
  })

  it('stops at the daily cap and says the allowance is used up', async () => {
    const { services, calls } = setup({ RENTCAST_ENABLED: 'true', RENTCAST_API_KEY: 'test-key-not-real', RENTCAST_DAILY_CAP: '1' })
    await searchHomes(services, input)
    const other = (await searchHomes(services, { ...input, locations: [{ city: 'Boise', state: 'ID' }] })).structuredContent
    expect(calls).toHaveLength(1)
    expect(other.spend_cap_reached).toBe(true)
    expect(other.notices?.join(' ')).toMatch(/allowance/)
    // Nothing was saved for Boise: only the allowance message, never "try a wider area".
    expect(other.funnel?.fetched).toBe(0)
    expect(other.notices).toHaveLength(1)
    expect(other.notices?.join(' ')).not.toMatch(/wider area/)
    expect(other.summary).toBe(CAP_REACHED_NOTHING_SAVED_SENTENCE)
  })
})

describe('toEnrichmentData', () => {
  it('maps measured, none-nearby, unknown and failed results onto the core shape', () => {
    const data = toEnrichmentData({
      near: [
        {
          criterion: 'near',
          kind: 'park',
          label: 'park',
          maxMiles: 1,
          searchedMiles: 1,
          status: 'partial',
          matching: 1,
          homes: {
            a: { status: 'measured', miles: 0.4, name: 'Example Park', meets: true },
            b: { status: 'none_within', searchedMiles: 1, meets: false },
            c: { status: 'unavailable', reason: 'enrichment unavailable' }
          }
        },
        {
          criterion: 'near',
          kind: 'school',
          label: 'school',
          maxMiles: 1,
          searchedMiles: 1,
          status: 'unverified',
          reason: 'enrichment unavailable',
          detail: 'map data covers California only',
          matching: 0,
          homes: {}
        }
      ],
      quietStreet: {
        criterion: 'quiet_street',
        status: 'measured',
        matching: 1,
        homes: {
          a: { status: 'measured', quiet: true, road: { name: 'Elm St', roadClass: 'residential', miles: 0.01, matchedBy: 'address' }, nearestMajorRoad: null, why: 'x' },
          b: { status: 'unknown_road', nearestMajorRoad: null, why: 'y' }
        }
      }
    })
    expect(data.homes.get('a')).toEqual({
      nearest: { park: { miles: 0.4, name: 'Example Park' } },
      quietStreet: { quiet: true, roadClass: 'residential', milesToMajorRoad: null }
    })
    expect(data.homes.get('b')).toEqual({ nearest: { park: null } })
    expect(data.homes.has('c')).toBe(false)
    expect(data.failures).toEqual({ school: 'map data covers California only' })
  })
})
