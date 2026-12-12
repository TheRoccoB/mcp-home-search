// Live data mode with every outside service replaced: RentCast answers through an injected fetch
// (fixture data, fake key), and OpenStreetMap is turned off, so map criteria must come back as
// unverified rather than failing the search.
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../../../src/config.js'
import type { SearchHomesInput } from '../../../src/core/index.js'
import { loadFixtures } from '../../../src/rentcast/index.js'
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
  const config = loadConfig({ DATA_MODE: 'live', OVERPASS_ENABLED: 'false', LOG_MCP_REQUESTS: 'false', ...env })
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
  it('fetches once, serves the repeat from the cache, and marks map criteria unverified when maps are off', async () => {
    const { services, calls } = setup({ RENTCAST_ENABLED: 'true', RENTCAST_API_KEY: 'test-key-not-real' })
    const first = (await searchHomes(services, input)).structuredContent
    expect(first.status).toBe('ok')
    expect(first.synthetic_data).toBe(false)
    expect(first.homes?.length).toBeGreaterThan(0)
    expect(first.from_cache).toBe(false)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('city=Seattle&state=WA')
    expect(calls[0]).toContain('bedrooms=3%3A*')
    expect(first.criteria_report?.unverified.map(u => [u.id, u.reason])).toEqual([
      ['near:park', 'Could not be measured: map lookups are turned off on this server'],
      ['quiet_street', 'Could not be measured: map lookups are turned off on this server']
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
  })
})

describe('toEnrichmentData', () => {
  it('maps measured, none-nearby, unknown and failed results onto the core shape', () => {
    const data = toEnrichmentData({
      queries: 3,
      near: [
        {
          criterion: 'near',
          kind: 'park',
          label: 'park',
          maxMiles: 1,
          searchedMiles: 1,
          status: 'partial',
          matching: 1,
          queries: 1,
          fromCache: false,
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
          detail: 'Overpass unavailable (busy): HTTP 504',
          matching: 0,
          queries: 1,
          fromCache: false,
          homes: {}
        }
      ],
      quietStreet: {
        criterion: 'quiet_street',
        status: 'measured',
        matching: 1,
        queries: 1,
        fromCache: false,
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
    expect(data.failures).toEqual({ school: 'the OpenStreetMap service did not answer; try again later' })
  })
})
