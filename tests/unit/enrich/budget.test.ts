import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_OVERPASS_DAILY_CAP,
  DEFAULT_OVERPASS_HOURLY_CAP,
  DEFAULT_OVERPASS_MAX_REQUESTS_PER_SEARCH,
  ENRICHMENT_UNAVAILABLE,
  OverpassUnavailableError,
  SearchRequestBudget,
  SqliteEnrichmentCache,
  SqliteOverpassRequestLog,
  createOverpassClient,
  enrichHomes,
  measureNearby,
  type OverpassFailure
} from '../../../src/enrich/index.js'
import { overpassJson, testClient } from '../../helpers/overpassReplay.js'
import { at } from './synthetic.js'

// Finding 1 of the second review on #5: a hard cap on Overpass requests, not only throttling.

const QUERY = '[out:json][timeout:25];node["leisure"="park"](30,-98,31,-97);out;'
const HOUR = 3600_000

async function failureOf(promise: Promise<unknown>): Promise<OverpassUnavailableError> {
  const error = await promise.then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(OverpassUnavailableError)
  return error as OverpassUnavailableError
}
const failure = async (p: Promise<unknown>): Promise<OverpassFailure> => (await failureOf(p)).failure

describe('Overpass request budget', () => {
  it('refuses request N+1 of the hour without calling fetch, and allows it again an hour later', async () => {
    let now = 10 * HOUR
    let calls = 0
    const client = testClient({ hourlyCap: 3, dailyCap: 100, now: () => now, fetch: async () => (calls++, new Response(overpassJson([]))) })
    for (let i = 0; i < 3; i++) await client.query(`${QUERY}/*${i}*/`)
    expect(calls).toBe(3)
    const refused = await failureOf(client.query(`${QUERY}/*4*/`))
    expect(refused.failure).toBe('capped')
    expect(refused.message).toMatch(/hour/)
    expect(calls).toBe(3)
    now += HOUR + 1
    await client.query(`${QUERY}/*4*/`)
    expect(calls).toBe(4)
  })

  it('enforces the daily cap over a rolling day', async () => {
    let now = 0
    let calls = 0
    const client = testClient({ hourlyCap: 100, dailyCap: 2, now: () => now, fetch: async () => (calls++, new Response(overpassJson([]))) })
    await client.query(`${QUERY}1`)
    now += 5 * HOUR
    await client.query(`${QUERY}2`)
    now += 5 * HOUR
    expect((await failureOf(client.query(`${QUERY}3`))).message).toMatch(/day/)
    expect(calls).toBe(2)
  })

  it('counts a request before it is queued, so a burst cannot overshoot the cap', async () => {
    let calls = 0
    const client = testClient({ hourlyCap: 2, fetch: async () => (calls++, new Response(overpassJson([]))) })
    const settled = await Promise.allSettled([1, 2, 3, 4].map(n => client.query(`${QUERY}${n}`)))
    expect(settled.map(s => s.status)).toEqual(['fulfilled', 'fulfilled', 'rejected', 'rejected'])
    expect(calls).toBe(2)
  })

  it('does not count cache hits, nor a queued request answered from the cache', async () => {
    let calls = 0
    const client = testClient({ hourlyCap: 1, fetch: async () => (calls++, new Response(overpassJson([]))) })
    // Two identical queries queued together: the second finds the first's answer in the cache.
    await Promise.all([client.query(QUERY), client.query(QUERY)])
    await client.query(QUERY)
    expect(calls).toBe(1)
    // The one slot of the hour was used by the single request sent.
    expect(await failure(client.query(`${QUERY}x`))).toBe('capped')
  })

  it('keeps the count in SQLite, so a restart (a new client) does not reset it', async () => {
    const db = new DatabaseSync(':memory:')
    let calls = 0
    const fetchFn = async () => (calls++, new Response(overpassJson([])))
    const first = testClient({ hourlyCap: 2, fetch: fetchFn, cache: new SqliteEnrichmentCache(db) })
    await first.query(`${QUERY}1`)
    await first.query(`${QUERY}2`)
    const afterRestart = testClient({ hourlyCap: 2, fetch: fetchFn, cache: new SqliteEnrichmentCache(db) })
    expect(await failure(afterRestart.query(`${QUERY}3`))).toBe('capped')
    expect(calls).toBe(2)
    expect(new SqliteOverpassRequestLog(db).countSince(0)).toBe(2)
  })

  it('a capped criterion comes back unverified with a reason, and is not cached as "nothing nearby"', async () => {
    let calls = 0
    const fetchFn = async () => (calls++, new Response(overpassJson([{ type: 'node', id: 1, ...at(100), tags: { name: 'P' } }])))
    const capped = testClient({ hourlyCap: 0, fetch: fetchFn })
    const result = await measureNearby(capped, [{ id: 'a', ...at(0) }], 'park', 1)
    expect(result).toMatchObject({ status: 'unverified', reason: ENRICHMENT_UNAVAILABLE, matching: 0 })
    expect(result.detail).toMatch(/capped/)
    expect(result.homes.a).toEqual({ status: 'unavailable', reason: ENRICHMENT_UNAVAILABLE })
    expect(calls).toBe(0)
  })

  it('caps the requests one search may send; the rest of the criteria come back unverified', async () => {
    let calls = 0
    const client = testClient({ maxRequestsPerSearch: 2, fetch: async () => (calls++, new Response(overpassJson([]))) })
    const report = await enrichHomes(client, [{ id: 'a', ...at(0) }], {
      near: [{ kind: 'park', maxMiles: 1 }, { kind: 'school', maxMiles: 1 }, { kind: 'grocery', maxMiles: 1 }],
      quietStreet: true
    })
    expect(calls).toBe(2)
    expect(report.near.map(r => r.status)).toEqual(['measured', 'measured', 'unverified'])
    expect(report.near[2]!.detail).toMatch(/capped.*this search/)
    expect(report.quietStreet).toMatchObject({ status: 'unverified', reason: ENRICHMENT_UNAVAILABLE })
  })

  it('a per-search limit passed by the caller overrides the client default', async () => {
    let calls = 0
    const client = testClient({ fetch: async () => (calls++, new Response(overpassJson([]))) })
    await enrichHomes(client, [{ id: 'a', ...at(0) }], { near: [{ kind: 'park', maxMiles: 1 }, { kind: 'school', maxMiles: 1 }] }, { maxRequests: 1 })
    expect(calls).toBe(1)
  })

  it('SearchRequestBudget hands out at most its limit', () => {
    const budget = new SearchRequestBudget(2)
    expect([budget.tryTake(), budget.tryTake(), budget.tryTake()]).toEqual([true, true, false])
    budget.refund()
    expect(budget.tryTake()).toBe(true)
  })

  it('has conservative defaults, far under the public instance\'s 10,000 requests a day', () => {
    expect(DEFAULT_OVERPASS_DAILY_CAP).toBeLessThanOrEqual(1000)
    expect(DEFAULT_OVERPASS_HOURLY_CAP).toBeLessThan(DEFAULT_OVERPASS_DAILY_CAP)
    expect(DEFAULT_OVERPASS_MAX_REQUESTS_PER_SEARCH).toBeLessThanOrEqual(DEFAULT_OVERPASS_HOURLY_CAP)
    const client = createOverpassClient({ enabled: true, url: 'https://overpass.test/', hourlyCap: 5, dailyCap: 6, maxRequestsPerSearch: 4, searchTimeoutMs: 9000 })
    expect(client.limits).toEqual({ hourlyCap: 5, dailyCap: 6, maxRequestsPerSearch: 4, searchTimeoutMs: 9000 })
  })
})
