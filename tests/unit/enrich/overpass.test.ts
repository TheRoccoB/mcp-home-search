import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  ENRICHMENT_CACHE_TTL_MS,
  MemoryEnrichmentCache,
  OVERPASS_USER_AGENT,
  OverpassUnavailableError,
  SqliteEnrichmentCache,
  createOverpassClient,
  type OverpassFailure
} from '../../../src/enrich/index.js'
import { loadRecordings, overpassJson, replayFetch, testClient } from '../../helpers/overpassReplay.js'

const QUERY = '[out:json][timeout:25];node["leisure"="park"](30,-98,31,-97);out;'
const ok = (elements: unknown[] = [{ type: 'node', id: 1, lat: 30.5, lon: -97.5, tags: { name: 'A park' } }]) =>
  new Response(overpassJson(elements), { status: 200 })

async function failureOf(promise: Promise<unknown>): Promise<OverpassFailure> {
  const error = await promise.then(() => undefined, (e: unknown) => e)
  expect(error).toBeInstanceOf(OverpassUnavailableError)
  return (error as OverpassUnavailableError).failure
}

describe('OverpassClient', () => {
  it('POSTs the query with a descriptive User-Agent and parses elements', async () => {
    const seen: Array<{ url: string, init: RequestInit | undefined }> = []
    const client = testClient({
      fetch: async (url, init) => {
        seen.push({ url: String(url), init })
        return ok()
      }
    })
    const result = await client.query(QUERY)
    expect(result.fromCache).toBe(false)
    expect(result.elements).toHaveLength(1)
    expect(seen[0]!.url).toBe('https://overpass.test/api/interpreter')
    expect(seen[0]!.init?.method).toBe('POST')
    expect(new Headers(seen[0]!.init?.headers).get('user-agent')).toBe(OVERPASS_USER_AGENT)
    expect(OVERPASS_USER_AGENT).toMatch(/mcp-home-search\/\S+ .*github\.com/)
    expect(new URLSearchParams(String(seen[0]!.init?.body)).get('data')).toBe(QUERY)
    expect(seen[0]!.init?.signal).toBeInstanceOf(AbortSignal)
  })

  it('answers a repeated query from the cache without calling the server', async () => {
    let calls = 0
    const client = testClient({ fetch: async () => (calls++, ok()) })
    await client.query(QUERY)
    const again = await client.query(QUERY)
    expect(again.fromCache).toBe(true)
    expect(again.elements).toHaveLength(1)
    expect(calls).toBe(1)
    expect(client.stats).toMatchObject({ requests: 1, cacheHits: 1 })
  })

  it('keeps answers for 30 days and asks again after that', async () => {
    let now = 1_000_000
    let calls = 0
    const client = testClient({ fetch: async () => (calls++, ok()), now: () => now })
    await client.query(QUERY)
    now += ENRICHMENT_CACHE_TTL_MS - 1
    expect((await client.query(QUERY)).fromCache).toBe(true)
    now += 2
    expect((await client.query(QUERY)).fromCache).toBe(false)
    expect(calls).toBe(2)
    expect(ENRICHMENT_CACHE_TTL_MS).toBe(30 * 24 * 3600 * 1000)
  })

  it('never calls the server when turned off, but still serves the cache', async () => {
    const cache = new MemoryEnrichmentCache()
    const on = testClient({ fetch: async () => ok(), cache })
    await on.query(QUERY)
    let calls = 0
    const off = testClient({ enabled: false, fetch: async () => (calls++, ok()), cache })
    expect((await off.query(QUERY)).fromCache).toBe(true)
    expect(await failureOf(off.query(QUERY.replace('park', 'garden')))).toBe('disabled')
    expect(calls).toBe(0)
  })

  it('runs one request at a time, pausing between them', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const pauses: number[] = []
    let now = 0
    const client = testClient({
      minIntervalMs: 1000,
      now: () => now,
      sleep: async (ms) => {
        pauses.push(ms)
        now += ms
      },
      fetch: async () => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise(resolve => setTimeout(resolve, 5))
        now += 200
        inFlight--
        return ok()
      }
    })
    const results = await Promise.all([1, 2, 3].map(n => client.query(`${QUERY}/*${n}*/`)))
    expect(results.every(r => !r.fromCache)).toBe(true)
    expect(maxInFlight).toBe(1)
    expect(pauses).toEqual([1000, 1000])
  })

  it('sends identical queued queries only once', async () => {
    let calls = 0
    const client = testClient({ fetch: async () => (calls++, ok()) })
    const [a, b] = await Promise.all([client.query(QUERY), client.query(QUERY)])
    expect(calls).toBe(1)
    expect(a.fromCache).toBe(false)
    expect(b.fromCache).toBe(true)
  })

  it('refuses at once when too many requests are waiting', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => (release = resolve))
    const client = testClient({ maxQueue: 2, fetch: async () => (await gate, ok()) })
    const running = [client.query(`${QUERY}1`), client.query(`${QUERY}2`)]
    expect(await failureOf(client.query(`${QUERY}3`))).toBe('busy')
    release()
    await Promise.all(running)
  })

  it('times out a slow server, then stops asking for a while', async () => {
    let now = 0
    let calls = 0
    const client = testClient({
      timeoutMs: 20,
      cooldownMs: 60_000,
      now: () => now,
      fetch: async (_url, init) => {
        calls++
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
        })
      }
    })
    expect(await failureOf(client.query(QUERY))).toBe('timeout')
    expect(await failureOf(client.query(`${QUERY}x`))).toBe('cooling_down')
    expect(calls).toBe(1)
    now += 60_001
    await failureOf(client.query(`${QUERY}y`))
    expect(calls).toBe(2)
  })

  it('treats the recorded "server at capacity" answer as unavailable and does not cache it', async () => {
    const recording = loadRecordings('fixtures/overpass/busy-502.json')[0]!
    const replay = replayFetch([recording])
    const client = testClient({ fetch: replay.fetch, cooldownMs: 0 })
    expect(await failureOf(client.query(recording.query))).toBe('server_error')
    expect(await failureOf(client.query(recording.query))).toBe('server_error')
    expect(replay.calls).toHaveLength(2)
  })

  it.each([
    [429, 'rate_limited'],
    [504, 'busy'],
    [500, 'server_error'],
    [400, 'bad_response']
  ] as const)('maps HTTP %i to %s', async (status, failure) => {
    const client = testClient({ fetch: async () => new Response('nope', { status }) })
    expect(await failureOf(client.query(QUERY))).toBe(failure)
  })

  it('backs off after a rate limit but not after a bad query', async () => {
    let calls = 0
    const bad = testClient({ fetch: async () => (calls++, new Response('bad query', { status: 400 })) })
    expect(await failureOf(bad.query(QUERY))).toBe('bad_response')
    expect(await failureOf(bad.query(`${QUERY}2`))).toBe('bad_response')
    expect(calls).toBe(2)
    const limited = testClient({ fetch: async () => new Response('slow down', { status: 429 }) })
    expect(await failureOf(limited.query(QUERY))).toBe('rate_limited')
    expect(await failureOf(limited.query(`${QUERY}2`))).toBe('cooling_down')
  })

  it('rejects a 200 answer whose remark says the query did not finish, and does not cache it', async () => {
    let calls = 0
    const client = testClient({
      cooldownMs: 0,
      fetch: async () => {
        calls++
        return new Response(overpassJson([], { remark: 'runtime error: Query timed out in "query" at line 1 after 26 seconds.' }))
      }
    })
    expect(await failureOf(client.query(QUERY))).toBe('server_error')
    await failureOf(client.query(QUERY))
    expect(calls).toBe(2)
  })

  it('reports a network error as unavailable', async () => {
    const client = testClient({
      fetch: async () => {
        throw new TypeError('fetch failed')
      }
    })
    expect(await failureOf(client.query(QUERY))).toBe('network_error')
  })

  it('refuses an answer whose Content-Length is over the limit without reading it, then backs off', async () => {
    let pulled = 0
    let calls = 0
    const client = testClient({
      maxResponseBytes: 1000,
      cooldownMs: 60_000,
      fetch: async () => {
        calls++
        const body = new ReadableStream<Uint8Array>({
          pull: (c) => {
            if (++pulled > 1000) c.close()
            else c.enqueue(new Uint8Array(10))
          }
        })
        return new Response(body, { status: 200, headers: { 'content-length': '5000000' } })
      }
    })
    expect(await failureOf(client.query(QUERY))).toBe('too_large')
    expect(pulled).toBeLessThanOrEqual(1)
    // Too large is worth backing off from: the next search does not download it again.
    expect(await failureOf(client.query(QUERY))).toBe('cooling_down')
    expect(calls).toBe(1)
  })

  it('stops reading a streamed answer once it passes the limit', async () => {
    let pulled = 0
    const client = testClient({
      maxResponseBytes: 1000,
      fetch: async () => {
        // A 10 MB body with no Content-Length: only a running count can stop it early.
        const body = new ReadableStream<Uint8Array>({
          pull: (c) => {
            if (++pulled > 100_000) c.close()
            else c.enqueue(new Uint8Array(100).fill(32))
          }
        })
        return new Response(body, { status: 200 })
      }
    })
    expect(await failureOf(client.query(QUERY))).toBe('too_large')
    expect(pulled).toBeLessThan(20)
  })

  it('counts the size limit in bytes, not characters', async () => {
    // 300 two-byte characters: under 500 characters, over 500 bytes.
    const elements = [{ type: 'node', id: 1, lat: 30.5, lon: -97.5, tags: { name: 'é'.repeat(300) } }]
    expect(overpassJson(elements).length).toBeLessThan(500)
    const client = testClient({ maxResponseBytes: 500, fetch: async () => ok(elements) })
    expect(await failureOf(client.query(QUERY))).toBe('too_large')
  })

  it('is built from the app config', () => {
    expect(createOverpassClient({ enabled: false, url: 'https://overpass.test/' }).enabled).toBe(false)
  })
})

describe('SqliteEnrichmentCache', () => {
  it('stores, expires and prunes entries', () => {
    const db = new DatabaseSync(':memory:')
    const cache = new SqliteEnrichmentCache(db)
    cache.set('a', '{"elements":[]}', 2000)
    expect(cache.get('a', 1000)).toBe('{"elements":[]}')
    expect(cache.get('a', 2000)).toBeUndefined()
    cache.set('a', 'v2', 5000)
    expect(cache.get('a', 3000)).toBe('v2')
    cache.prune(6000)
    expect((db.prepare('SELECT COUNT(*) AS n FROM enrichment_cache').get() as { n: number }).n).toBe(0)
    // A second store on the same database reuses the table.
    expect(() => new SqliteEnrichmentCache(db)).not.toThrow()
  })

  it('backs the client so answers survive a new client', async () => {
    const db = new DatabaseSync(':memory:')
    let calls = 0
    const fetchFn = async () => (calls++, ok())
    await testClient({ fetch: fetchFn, cache: new SqliteEnrichmentCache(db) }).query(QUERY)
    const second = await testClient({ fetch: fetchFn, cache: new SqliteEnrichmentCache(db) }).query(QUERY)
    expect(second.fromCache).toBe(true)
    expect(calls).toBe(1)
  })
})
