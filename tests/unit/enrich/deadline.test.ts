import { describe, expect, it } from 'vitest'
import { ENRICHMENT_UNAVAILABLE, OverpassUnavailableError, enrichHomes } from '../../../src/enrich/index.js'
import { overpassJson, testClient } from '../../helpers/overpassReplay.js'
import { at } from './synthetic.js'

// Finding 4 of the second review on #5: a time budget per search.

const HOMES = [{ id: 'a', ...at(0), address: '1 Oak St' }]

/** A fetch that never answers until its signal aborts, counting calls. */
function hangingFetch(): { fetch: typeof fetch, calls: () => number } {
  let calls = 0
  return {
    calls: () => calls,
    fetch: async (_url, init) => {
      calls++
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
      })
    }
  }
}

describe('per-search deadline', () => {
  it('stops at the deadline: unfinished criteria come back unverified, and nothing more is sent', async () => {
    const hang = hangingFetch()
    const client = testClient({ fetch: hang.fetch, timeoutMs: 60_000 })
    const started = Date.now()
    const report = await enrichHomes(client, HOMES, {
      near: [{ kind: 'park', maxMiles: 1 }, { kind: 'school', maxMiles: 1 }],
      quietStreet: true
    }, { timeoutMs: 50 })
    expect(Date.now() - started).toBeLessThan(2000)
    expect(report.timedOut).toBe(true)
    for (const r of [...report.near, report.quietStreet!]) {
      expect(r).toMatchObject({ status: 'unverified', reason: ENRICHMENT_UNAVAILABLE })
      expect(r.detail).toMatch(/deadline/)
    }
    // Only the first request went out; the later criteria were never sent.
    expect(hang.calls()).toBe(1)
  })

  it('a caller giving up (its AbortSignal) ends the search the same way', async () => {
    const hang = hangingFetch()
    const client = testClient({ fetch: hang.fetch, timeoutMs: 60_000 })
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 20)
    const report = await enrichHomes(client, HOMES, { near: [{ kind: 'park', maxMiles: 1 }] }, { signal: controller.signal, timeoutMs: 60_000 })
    expect(report.near[0]).toMatchObject({ status: 'unverified', reason: ENRICHMENT_UNAVAILABLE })
    expect(hang.calls()).toBe(1)
  })

  it('drops queued requests whose caller has gone before sending them', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => (release = resolve))
    const sent: string[] = []
    const client = testClient({
      fetch: async (_url, init) => {
        const q = new URLSearchParams(String(init?.body)).get('data')!
        sent.push(q)
        if (q === 'first') await gate
        return new Response(overpassJson([]))
      }
    })
    const first = client.query('first')
    const controller = new AbortController()
    const second = client.query('second', { signal: controller.signal })
    controller.abort()
    const error = await second.then(() => undefined, (e: unknown) => e)
    expect(error).toBeInstanceOf(OverpassUnavailableError)
    expect((error as OverpassUnavailableError).failure).toBe('deadline')
    release()
    await first
    // Let the queue run on: the dropped request must never reach fetch.
    await client.query('third')
    expect(sent).toEqual(['first', 'third'])
  })

  it('a caller giving up does not make the client back off from the server', async () => {
    const hang = hangingFetch()
    let ok = false
    const client = testClient({
      cooldownMs: 60_000,
      timeoutMs: 60_000,
      fetch: async (url, init) => (ok ? new Response(overpassJson([])) : hang.fetch(url, init))
    })
    const controller = new AbortController()
    const pending = client.query('slow', { signal: controller.signal })
    setTimeout(() => controller.abort(), 10)
    await pending.catch(() => undefined)
    ok = true
    await expect(client.query('next')).resolves.toMatchObject({ fromCache: false })
  })

  it('defaults to the client\'s search time limit (about 12 seconds)', () => {
    const client = testClient({ fetch: async () => new Response(overpassJson([])) })
    expect(client.limits.searchTimeoutMs).toBeGreaterThanOrEqual(10_000)
    expect(client.limits.searchTimeoutMs).toBeLessThanOrEqual(15_000)
  })
})
