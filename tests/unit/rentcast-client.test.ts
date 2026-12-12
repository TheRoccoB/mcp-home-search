import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Config } from '../../src/config.js'
import { RentCastClient } from '../../src/rentcast/client.js'
import type { ListingQueryInput } from '../../src/rentcast/query.js'
import type { RentCastListing } from '../../src/rentcast/schema.js'
import { Storage } from '../../src/storage/index.js'
import { takeBlockedNetworkAttempts } from '../setup/no-network.js'

// A made-up key: the client must put it in the X-Api-Key header and nowhere else.
const FAKE_KEY = 'test-key-not-real'
const HOUR = 3_600_000
const DAY = 24 * HOUR

const LISTING: RentCastListing = {
  id: '100-Example-St,-Austin,-TX-78701',
  formattedAddress: '100 Example St, Austin, TX 78701',
  city: 'Austin',
  state: 'TX',
  price: 400000,
  bedrooms: 3,
  status: 'Active'
}

function rentcastConfig(overrides: Partial<Config['rentcast']> = {}): Config['rentcast'] {
  return { enabled: true, apiKey: FAKE_KEY, monthlyCap: 50, dailyCap: 15, billingDay: 11, ...overrides }
}

function fakeFetch(body: unknown = [LISTING], init: ResponseInit = { status: 200 }) {
  return vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) }
  }))
}

class Clock {
  constructor(public t = Date.parse('2026-12-01T12:00:00.000Z')) {}
  now = () => new Date(this.t)
  advance(ms: number) {
    this.t += ms
  }
}

const stores: Storage[] = []
afterEach(() => {
  for (const s of stores.splice(0)) s.close()
  expect(takeBlockedNetworkAttempts()).toEqual([])
})

function setup(config = rentcastConfig(), fetchImpl = fakeFetch(), storage = Storage.openInMemory()) {
  stores.push(storage)
  const clock = new Clock()
  const client = new RentCastClient({ config, storage, fetch: fetchImpl, now: clock.now })
  return { client, clock, fetchImpl, storage }
}

/** A different query each time (so the cache never answers), by varying the price ceiling. */
function nthQuery(n: number): ListingQueryInput {
  return { kind: 'sale', location: { kind: 'city', city: 'Austin', state: 'TX' }, price: { max: 100_000 + n } }
}

describe('RentCastClient spend caps', () => {
  it('sends 50 requests in a month with the default caps, refuses request 51 and fetches nothing for it', async () => {
    const { client, clock, fetchImpl } = setup()
    // 10 a day for 5 days stays under the daily cap of 15 and reaches the monthly cap of 50.
    for (let n = 1; n <= 50; n++) {
      const result = await client.search(nthQuery(n))
      expect(result.source).toBe('live')
      if (n % 10 === 0) clock.advance(DAY)
    }
    expect(fetchImpl).toHaveBeenCalledTimes(50)

    const result51 = await client.search(nthQuery(51))
    expect(fetchImpl).toHaveBeenCalledTimes(50)
    expect(result51.source).toBe('none')
    expect(result51.listings).toEqual([])
    expect(result51.refused?.reason).toBe('monthly-cap')
    expect(result51.budget?.monthly).toEqual({ used: 50, cap: 50, remaining: 0 })
    expect(client.ledger.totalCount()).toBe(50)
  })

  it('refuses the 16th request in 24 hours, and allows requests again a day later', async () => {
    const { client, clock, fetchImpl } = setup()
    for (let n = 1; n <= 15; n++) await client.search(nthQuery(n))
    const refused = await client.search(nthQuery(16))
    expect(refused.refused?.reason).toBe('daily-cap')
    expect(fetchImpl).toHaveBeenCalledTimes(15)

    clock.advance(DAY + 1)
    expect((await client.search(nthQuery(16))).source).toBe('live')
    expect(fetchImpl).toHaveBeenCalledTimes(16)
  })

  it('counts the monthly cap over a rolling 31 days, not a calendar month', async () => {
    const { client, clock, fetchImpl } = setup(rentcastConfig({ monthlyCap: 3, dailyCap: 100 }))
    clock.t = Date.parse('2026-12-31T12:00:00.000Z')
    for (let n = 1; n <= 3; n++) await client.search(nthQuery(n))
    clock.t = Date.parse('2027-01-01T12:00:00.000Z') // a new calendar month, same billing window
    expect((await client.search(nthQuery(4))).refused?.reason).toBe('monthly-cap')
    clock.t = Date.parse('2027-01-31T12:00:01.000Z') // 31 days after the first three
    expect((await client.search(nthQuery(4))).source).toBe('live')
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })

  it('refuses every request when a cap is 0', async () => {
    const { client, fetchImpl } = setup(rentcastConfig({ monthlyCap: 0 }))
    expect((await client.search(nthQuery(1))).refused?.reason).toBe('monthly-cap')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('counts failed requests against the cap', async () => {
    const failing = fakeFetch({ status: 500, error: 'server' }, { status: 500 })
    const { client, fetchImpl } = setup(rentcastConfig({ dailyCap: 2 }), failing)
    const first = await client.search(nthQuery(1))
    expect(first.source).toBe('none')
    expect(first.error).toMatch(/500/)
    await client.search(nthQuery(2))
    expect((await client.search(nthQuery(3))).refused?.reason).toBe('daily-cap')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    expect(client.ledger.recent().map(r => r.outcome)).toEqual(['error', 'error'])
  })

  it('keeps the count in the database file across restarts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homes-ledger-'))
    try {
      const config = rentcastConfig({ dailyCap: 2 })
      const first = Storage.openInDataDir(dir)
      const a = new RentCastClient({ config, storage: first, fetch: fakeFetch() })
      await a.search(nthQuery(1))
      await a.search(nthQuery(2))
      first.close()

      const fetchImpl = fakeFetch()
      const second = Storage.openInDataDir(dir)
      stores.push(second)
      const b = new RentCastClient({ config, storage: second, fetch: fetchImpl })
      expect((await b.search(nthQuery(3))).refused?.reason).toBe('daily-cap')
      expect(fetchImpl).not.toHaveBeenCalled()
    } finally {
      for (const s of stores.splice(0)) s.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes the ledger row before the request goes out', async () => {
    let rowsSeenDuringFetch = -1
    const storage = Storage.openInMemory()
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      rowsSeenDuringFetch = Number((storage.db.prepare('SELECT COUNT(*) AS n FROM rentcast_requests WHERE outcome = \'pending\'').get() as { n: number }).n)
      return new Response('[]', { status: 200 })
    })
    const { client } = setup(rentcastConfig(), fetchImpl, storage)
    await client.search(nthQuery(1))
    expect(rowsSeenDuringFetch).toBe(1)
    expect(client.ledger.recent()[0]).toMatchObject({ outcome: 'ok', http_status: 200, result_count: 0 })
  })
})

describe('RentCastClient when off', () => {
  it('makes no request when RentCast is disabled', async () => {
    const { client, fetchImpl } = setup(rentcastConfig({ enabled: false }))
    const result = await client.search(nthQuery(1))
    expect(result.refused?.reason).toBe('disabled')
    expect(result.source).toBe('none')
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(client.ledger.totalCount()).toBe(0)
  })

  it('makes no request without an API key', async () => {
    const { client, fetchImpl } = setup(rentcastConfig({ apiKey: undefined }))
    expect((await client.search(nthQuery(1))).refused?.reason).toBe('no-api-key')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('RentCastClient cache', () => {
  it('answers the same query from the cache without a second request', async () => {
    const { client, fetchImpl } = setup()
    const first = await client.search({ kind: 'sale', location: { kind: 'city', city: 'Austin', state: 'TX' }, propertyTypes: ['Condo', 'Townhouse'] })
    const second = await client.search({ kind: 'sale', location: { kind: 'city', city: 'Austin', state: 'tx' }, propertyTypes: ['Townhouse', 'Condo'] })
    expect(first.source).toBe('live')
    expect(second.source).toBe('cache')
    expect(second.listings).toEqual(first.listings)
    expect(second.dataAsOf).toBe(first.dataAsOf)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(client.ledger.totalCount()).toBe(1)
  })

  it('fetches again once the cached response is 12 hours old', async () => {
    const { client, clock, fetchImpl } = setup()
    await client.search(nthQuery(1))
    clock.advance(12 * HOUR - 1)
    expect((await client.search(nthQuery(1))).source).toBe('cache')
    clock.advance(1)
    expect((await client.search(nthQuery(1))).source).toBe('live')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('serves an expired response, marked stale, when the cap is used up', async () => {
    const { client, clock, fetchImpl } = setup(rentcastConfig({ dailyCap: 1 }))
    await client.search(nthQuery(1))
    clock.advance(13 * HOUR)
    const result = await client.search(nthQuery(1))
    expect(result.source).toBe('stale-cache')
    expect(result.refused?.reason).toBe('daily-cap')
    expect(result.listings).toHaveLength(1)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('serves an expired response, marked stale, when RentCast fails', async () => {
    let fail = false
    const fetchImpl = vi.fn<typeof fetch>(async () => fail
      ? new Response('{"status":503}', { status: 503 })
      : new Response(JSON.stringify([LISTING]), { status: 200 }))
    const { client, clock } = setup(rentcastConfig(), fetchImpl)
    await client.search(nthQuery(1))
    clock.advance(13 * HOUR)
    fail = true
    const result = await client.search(nthQuery(1))
    expect(result.source).toBe('stale-cache')
    expect(result.error).toMatch(/503/)
    expect(result.listings).toHaveLength(1)
  })
})

describe('RentCastClient request', () => {
  it('sends the key only in the X-Api-Key header, to the right endpoint', async () => {
    const { client, fetchImpl } = setup()
    const result = await client.search({ kind: 'rental', location: { kind: 'city', city: 'Denver', state: 'CO' }, bedrooms: { min: 2 } })
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(String(url)).toBe('https://api.rentcast.io/v1/listings/rental/long-term?city=Denver&state=CO&bedrooms=2%3A*&status=Active&limit=500')
    expect(String(url)).not.toContain(FAKE_KEY)
    expect((init?.headers as Record<string, string>)['X-Api-Key']).toBe(FAKE_KEY)
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY)
    expect(JSON.stringify(client.ledger.recent())).not.toContain(FAKE_KEY)
  })

  it('reports a full page and the total count', async () => {
    const page = Array.from({ length: 2 }, (_, i) => ({ ...LISTING, id: `id-${i}` }))
    const fetchImpl = fakeFetch(page, { status: 200, headers: { 'X-Total-Count': '812' } })
    const { client } = setup(rentcastConfig(), fetchImpl)
    const result = await client.search({ ...nthQuery(1), limit: 2 })
    expect(result.fullPage).toBe(true)
    expect(result.totalCount).toBe(812)
  })

  it('treats a response in the wrong shape as a failure', async () => {
    const { client } = setup(rentcastConfig(), fakeFetch({ not: 'an array' }))
    const result = await client.search(nthQuery(1))
    expect(result.source).toBe('none')
    expect(result.error).toMatch(/unexpected shape/)
    expect(client.ledger.recent()[0]?.outcome).toBe('error')
  })
})

describe('RentCastClient spend caps under pressure', () => {
  it('never goes past the daily cap when many different searches run at once', async () => {
    const { client, fetchImpl } = setup()
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => client.search(nthQuery(i + 1))))
    expect(fetchImpl).toHaveBeenCalledTimes(15)
    expect(results.filter(r => r.source === 'live')).toHaveLength(15)
    expect(results.filter(r => r.refused?.reason === 'daily-cap')).toHaveLength(25)
    expect(client.ledger.totalCount()).toBe(15)
  })

  it('spends one request on identical searches that run at once', async () => {
    const { client, fetchImpl } = setup()
    const results = await Promise.all([1, 2, 3].map(() => client.search(nthQuery(1))))
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(results.every(r => r.source === 'live')).toBe(true)
    expect(client.ledger.totalCount()).toBe(1)
  })

  it('shares one ledger between two connections to the same file (two server processes)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homes-ledger-'))
    try {
      const config = rentcastConfig({ dailyCap: 3 })
      const fetchA = fakeFetch()
      const fetchB = fakeFetch()
      const storageA = Storage.openInDataDir(dir)
      const storageB = Storage.openInDataDir(dir)
      stores.push(storageA, storageB)
      const a = new RentCastClient({ config, storage: storageA, fetch: fetchA })
      const b = new RentCastClient({ config, storage: storageB, fetch: fetchB })
      await Promise.all([1, 2, 3, 4, 5, 6].map(n => (n % 2 ? a : b).search(nthQuery(n))))
      expect(fetchA.mock.calls.length + fetchB.mock.calls.length).toBe(3)
    } finally {
      for (const s of stores.splice(0)) s.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails closed when a cap is not a usable number', async () => {
    for (const bad of [Number.NaN, -1, Number.NEGATIVE_INFINITY]) {
      const { client, fetchImpl } = setup(rentcastConfig({ monthlyCap: bad }))
      expect((await client.search(nthQuery(1))).refused?.reason).toBe('monthly-cap')
      expect(fetchImpl).not.toHaveBeenCalled()
    }
    const { client, fetchImpl } = setup(rentcastConfig({ dailyCap: Number.NaN }))
    expect((await client.search(nthQuery(1))).refused?.reason).toBe('daily-cap')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('still counts requests after the clock is set back', async () => {
    const { client, clock, fetchImpl } = setup(rentcastConfig({ dailyCap: 2 }))
    await client.search(nthQuery(1))
    await client.search(nthQuery(2))
    clock.advance(-7 * DAY)
    expect((await client.search(nthQuery(3))).refused?.reason).toBe('daily-cap')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('counts a request whose fetch throws synchronously', async () => {
    const throwing = vi.fn<typeof fetch>(() => {
      throw new TypeError('boom')
    })
    const { client } = setup(rentcastConfig(), throwing)
    const result = await client.search(nthQuery(1))
    expect(result.error).toMatch(/boom/)
    expect(client.ledger.recent()[0]?.outcome).toBe('error')
    expect(client.budget().daily.used).toBe(1)
  })

  it('treats a damaged cache entry as missing instead of throwing', async () => {
    const { client, storage, fetchImpl } = setup()
    await client.search(nthQuery(1))
    storage.db.prepare('UPDATE rentcast_cache SET body = ?').run('{not json')
    const result = await client.search(nthQuery(1))
    expect(result.source).toBe('live')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
})
