import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../../src/config.js'
import type { SearchHomesInput } from '../../src/core/index.js'
import { RequestLedger, loadFixtures } from '../../src/rentcast/index.js'
import { liveServices, searchHomes } from '../../src/search/index.js'
import {
  ALERT_INTERVAL_MS,
  UsageAlerts,
  alertMessage,
  collectLimits,
  startUsageAlerts,
  type LimitView,
  type MonitorSources
} from '../../src/stats/index.js'
import { Storage } from '../../src/storage/index.js'

// Usage alerts: an injected fetch stands in for the webhook; nothing reaches the network.

const HOOK = 'https://hooks.example.com/services/T000/B000/not-a-real-secret'
const NOW = new Date('2026-12-12T12:00:00Z')
const HOUR = 60 * 60 * 1000

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const fn of cleanup.splice(0).reverse()) await fn()
})

function fileStorage(): { open: () => Storage } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homes-alerts-'))
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }))
  return {
    open: () => {
      const s = Storage.openInDataDir(dir)
      cleanup.push(() => s.close())
      return s
    }
  }
}

interface Hook {
  fetch: typeof fetch
  texts: string[]
  urls: string[]
}

function hook(respond: () => Response | Promise<Response> = () => new Response('ok', { status: 200 })): Hook {
  const texts: string[] = []
  const urls: string[] = []
  const f: typeof fetch = async (input, init) => {
    urls.push(String(input))
    texts.push((JSON.parse(String(init?.body)) as { text: string }).text)
    return respond()
  }
  return { fetch: f, texts, urls }
}

/** RentCast caps 10 a day and 100 a month, in the given storage. */
function rentcast(storage: Storage): { ledger: RequestLedger, limits: (now?: Date) => LimitView[] } {
  const ledger = new RequestLedger(storage, { dailyCap: 10, monthlyCap: 100 })
  const sources: MonitorSources = { dataMode: 'live', rentcastEnabled: true, ledger, db: storage.db }
  return { ledger, limits: (now = NOW) => collectLimits(sources, now) }
}

function fill(ledger: RequestLedger, n: number, hoursAgo = 1): void {
  for (let i = 0; i < n; i++) ledger.reserve(new Date(NOW.getTime() - hoursAgo * HOUR), '/v1/listings/sale', `k${i}`)
}

describe('usage alerts', () => {
  it('start nothing and send nothing without a webhook (or without a database)', async () => {
    vi.useFakeTimers()
    const h = hook()
    const storage = Storage.openInMemory()
    cleanup.push(() => storage.close())
    const { ledger, limits } = rentcast(storage)
    fill(ledger, 10)
    expect(startUsageAlerts(undefined, storage, () => limits(), { fetch: h.fetch })).toBeUndefined()
    expect(startUsageAlerts(HOOK, undefined, () => limits(), { fetch: h.fetch })).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(10 * ALERT_INTERVAL_MS)
    expect(h.texts).toEqual([])
    expect(loadConfig({}).alerts.webhookUrl).toBeUndefined()
  })

  it('sends one message at 80% and one at 100%, never twice in the same window', async () => {
    const storage = Storage.openInMemory()
    cleanup.push(() => storage.close())
    const { ledger, limits } = rentcast(storage)
    const h = hook()
    let now = NOW
    const alerts = new UsageAlerts({ storage, webhookUrl: HOOK, limits: () => limits(now), fetch: h.fetch, now: () => now, log: () => {} })

    fill(ledger, 7)
    expect(await alerts.check()).toBe(0)
    fill(ledger, 1)
    expect(await alerts.check()).toBe(1)
    expect(await alerts.check()).toBe(0)
    expect(h.texts).toHaveLength(1)
    expect(h.texts[0]).toContain('Warning: 80% of a limit used. RentCast listings, last 24 hours: 8 of 10 (80%)')
    expect(h.urls).toEqual([HOOK])

    fill(ledger, 2)
    expect(await alerts.check()).toBe(1)
    expect(await alerts.check()).toBe(0)
    expect(h.texts[1]).toContain('Limit reached. RentCast listings, last 24 hours: 10 of 10 (100%)')
    expect(h.texts[1]).toContain('Users now see: Searches show cached listings only.')

    // A day later the old requests have left the window; nothing is due until it fills again.
    now = new Date(NOW.getTime() + 25 * HOUR)
    expect(await alerts.check()).toBe(0)
    expect(h.texts).toHaveLength(2)
  })

  it('jumping straight to 100% sends only the 100% message', async () => {
    const storage = Storage.openInMemory()
    cleanup.push(() => storage.close())
    const { ledger, limits } = rentcast(storage)
    const h = hook()
    const alerts = new UsageAlerts({ storage, webhookUrl: HOOK, limits: () => limits(), fetch: h.fetch, now: () => NOW, log: () => {} })
    fill(ledger, 10)
    expect(await alerts.check()).toBe(1)
    expect(h.texts[0]).toContain('Limit reached')
  })

  it('does not repeat a message after a restart', async () => {
    const file = fileStorage()
    const first = file.open()
    const { ledger } = rentcast(first)
    fill(ledger, 9)
    const h1 = hook()
    expect(await new UsageAlerts({ storage: first, webhookUrl: HOOK, limits: () => rentcast(first).limits(), fetch: h1.fetch, now: () => NOW, log: () => {} }).check()).toBe(1)
    first.close()

    const second = file.open()
    const h2 = hook()
    const later = new Date(NOW.getTime() + HOUR)
    const again = new UsageAlerts({ storage: second, webhookUrl: HOOK, limits: () => rentcast(second).limits(later), fetch: h2.fetch, now: () => later, log: () => {} })
    expect(await again.check()).toBe(0)
    expect(h2.texts).toEqual([])
  })

  it('a failed send is not recorded, never throws, and is tried again on the next check', async () => {
    const storage = Storage.openInMemory()
    cleanup.push(() => storage.close())
    const { ledger, limits } = rentcast(storage)
    fill(ledger, 8)
    const logs: string[] = []
    let mode: 'reject' | '500' | 'ok' = 'reject'
    const h = hook(() => {
      if (mode === 'reject') throw new TypeError(`fetch failed for ${HOOK}`)
      return new Response('no', { status: mode === '500' ? 500 : 200 })
    })
    const alerts = new UsageAlerts({ storage, webhookUrl: HOOK, limits: () => limits(), fetch: h.fetch, now: () => NOW, log: line => logs.push(line) })
    await expect(alerts.check()).resolves.toBe(0)
    mode = '500'
    await expect(alerts.check()).resolves.toBe(0)
    mode = 'ok'
    await expect(alerts.check()).resolves.toBe(1)
    expect(h.texts).toHaveLength(3)
    expect(logs.join('\n')).not.toContain('not-a-real-secret')
    expect(logs.join('\n')).toContain('TypeError')
  })

  it('gives up on a webhook that does not answer, after its timeout', async () => {
    const storage = Storage.openInMemory()
    cleanup.push(() => storage.close())
    const { ledger, limits } = rentcast(storage)
    fill(ledger, 8)
    const hang: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error))
    })
    const alerts = new UsageAlerts({ storage, webhookUrl: HOOK, limits: () => limits(), fetch: hang, timeoutMs: 50, now: () => NOW, log: () => {} })
    await expect(alerts.check()).resolves.toBe(0)
  })

  it('messages hold no personal data', () => {
    const storage = Storage.openInMemory()
    cleanup.push(() => storage.close())
    const { ledger, limits } = rentcast(storage)
    ledger.reserve(NOW, '/v1/listings/sale', 'sale|city=Example City|zip=00000')
    const text = alertMessage(limits()[0]!, 100)
    expect(text).not.toMatch(/Example City|zip=|@|\d+\.\d+\.\d+\.\d+/)
  })

  it('a failing or hanging webhook never affects a search', async () => {
    const body = loadFixtures().find(f => f.name === 'seattle-wa-sale')!.response.body
    const listings: typeof fetch = async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    const config = loadConfig({ DATA_MODE: 'live', OVERPASS_ENABLED: 'false', RENTCAST_ENABLED: 'true', RENTCAST_API_KEY: 'test-key-not-real', RENTCAST_DAILY_CAP: '1' })
    const storage = Storage.openInMemory()
    cleanup.push(() => storage.close())
    const services = liveServices(config, { storage, fetch: listings })
    const sources: MonitorSources = { dataMode: 'live', rentcastEnabled: true, ledger: services.ledger!, db: storage.db }
    let calls = 0
    const hang: typeof fetch = () => {
      calls++
      return new Promise(() => {})
    }
    const alerts = new UsageAlerts({ storage, webhookUrl: HOOK, limits: () => collectLimits(sources), fetch: hang, timeoutMs: 60_000, log: () => {} })
    const input: SearchHomesInput = { locations: [{ city: 'Seattle', state: 'WA' }], listing_type: 'sale', other_criteria: [], mentioned_protected_characteristics: [] }

    const first = await searchHomes(services, input)
    void alerts.check() // the cap is now reached; the webhook never answers
    const second = await searchHomes(services, input)
    expect(calls).toBe(1)
    expect(JSON.stringify(first)).toContain('Seattle')
    expect(JSON.stringify(second)).toContain('Seattle')
  })
})
