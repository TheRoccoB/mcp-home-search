// A listings service that does not answer (RentCast down or timing out) is an error, not an empty
// market: when every request fails nothing was searched, and the result says so to the model and
// the widget; when only part fails, the homes that came back are shown and the gap is flagged.
// No network: listings come from the synthetic fixtures, failures from a stub.
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { describe, expect, it } from 'vitest'
import type { SearchHomesInput } from '../../../src/core/index.js'
import type { ListingSearchResult, ListingSource } from '../../../src/rentcast/index.js'
import {
  LISTINGS_UNAVAILABLE_MESSAGE,
  fixtureServices,
  listingsFailure,
  searchHomes,
  type AppServices
} from '../../../src/search/index.js'
import { buildMcpServer } from '../../../src/server.js'

const seattle = { locations: [{ city: 'Seattle', state: 'WA' }], listing_type: 'sale', bedrooms: { min: 3 }, mentioned_protected_characteristics: [] } as unknown as SearchHomesInput
const twoCities = { ...seattle, locations: [{ city: 'Seattle', state: 'WA' }, { city: 'Austin', state: 'TX' }] } as unknown as SearchHomesInput

function failed(query: Parameters<ListingSource['search']>[0]): ListingSearchResult {
  return { query: query as never, queryKey: 'x', listings: [], source: 'none', dataAsOf: null, fullPage: false, totalCount: null, refused: null, error: 'RentCast request timed out', budget: null }
}

/** Fixture services whose listings requests fail: all of them, or every one after the first. */
function failingServices(mode: 'all' | 'after-first'): AppServices {
  const services = fixtureServices()
  const inner = services.listings
  let n = 0
  return {
    ...services,
    listings: {
      search: async (q) => {
        n++
        return mode === 'all' || n > 1 ? failed(q) : inner.search(q)
      }
    }
  }
}

describe('listingsFailure', () => {
  const ok = { source: 'live', error: null } as ListingSearchResult
  const err = { source: 'none', error: 'timeout' } as ListingSearchResult
  const capped = { source: 'none', error: null, refused: { reason: 'monthly-cap', message: '' } } as unknown as ListingSearchResult
  it('is "all" when nothing answered and something failed, "part" when some answered, null when none failed', () => {
    expect(listingsFailure([err])).toBe('all')
    expect(listingsFailure([err, capped])).toBe('all')
    expect(listingsFailure([ok, err])).toBe('part')
    expect(listingsFailure([ok, capped])).toBeNull()
    expect(listingsFailure([capped])).toBeNull()
    expect(listingsFailure([ok])).toBeNull()
  })
})

describe('search_homes when the listings service fails', () => {
  it('every request failed: status listings_unavailable, no counts, no funnel, a message that rules out "no homes"', async () => {
    const out = await searchHomes(failingServices('all'), seattle)
    const sc = out.structuredContent
    expect(sc.status).toBe('listings_unavailable')
    expect(sc.listings_service_failed).toBe('all')
    expect(sc.message).toBe(LISTINGS_UNAVAILABLE_MESSAGE)
    expect(sc.message).toMatch(/not an empty market/)
    expect(sc.message).toMatch(/do not tell the user there are no homes/)
    expect(sc).not.toHaveProperty('funnel')
    expect(sc).not.toHaveProperty('total_found')
    expect(sc).not.toHaveProperty('homes')
    expect(out.meta.homes).toEqual([])
  })

  it('reaches the model through the tool: the text content says service failure, and the result validates', async () => {
    const server = buildMcpServer(failingServices('all'))
    const [a, b] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'failure-test', version: '0' })
    await server.connect(b)
    await client.connect(a)
    try {
      const r = await client.callTool({ name: 'search_homes', arguments: seattle as unknown as Record<string, unknown> })
      expect(r.isError).toBeFalsy()
      const text = JSON.stringify(r.content)
      expect(text).toContain('listings_unavailable')
      expect(text).toContain('not an empty market')
      expect(text).not.toContain('total_found')
    } finally {
      await client.close()
      await server.close()
    }
  })

  it('one of two requests failed: the homes that came back, flagged as partial with a notice', async () => {
    const out = await searchHomes(failingServices('after-first'), twoCities)
    const sc = out.structuredContent
    expect(sc.status).toBe('ok')
    expect(sc.listings_service_failed).toBe('part')
    expect(sc.homes?.length).toBeGreaterThan(0)
    expect(sc.notices?.some(n => /did not answer for part of this search/.test(n))).toBe(true)
    // The count sentence the widget shows says so too, and the model is told to say it.
    expect(sc.summary).toMatch(/These results are partial: the listings service did not answer for part of the area\.$/)
    expect(sc.summary_instruction).toMatch(/partial/)
  })

  it('a search where everything answered is not flagged', async () => {
    const out = await searchHomes(fixtureServices(), twoCities)
    expect(out.structuredContent.status).toBe('ok')
    expect(out.structuredContent).not.toHaveProperty('listings_service_failed')
    expect(out.structuredContent.summary).not.toMatch(/partial/)
  })
})
