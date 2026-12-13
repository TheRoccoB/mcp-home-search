import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { loadConfig } from '../../src/config.js'
import type { SearchHomesInput } from '../../src/core/index.js'
import { RequestLedger, loadFixtures } from '../../src/rentcast/index.js'
import { fixtureServices, liveServices, searchHomes, type AppServices } from '../../src/search/index.js'
import { createApp } from '../../src/server.js'
import {
  USAGE_NAMESPACE,
  UsageLog,
  cacheHitRate,
  collectStats,
  normalizeLabel,
  renderStatsPage,
  usageMigrations
} from '../../src/stats/index.js'
import { Storage } from '../../src/storage/index.js'
import { hostRequest } from '../helpers/hostRequest.js'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})

function memory(): Storage {
  const s = Storage.openInMemory()
  cleanup.push(() => s.close())
  return s
}

const seattle: SearchHomesInput = {
  locations: [{ city: 'Seattle', state: 'WA' }],
  listing_type: 'sale',
  bedrooms: { min: 3 },
  other_criteria: ['updated kitchen', 'Call me at 555-123-4567 or someone@example.com'],
  mentioned_protected_characteristics: []
}

describe('normalizeLabel', () => {
  it('lowercases, trims and masks numbers, links and email addresses', () => {
    expect(normalizeLabel('  Updated   KITCHEN ')).toBe('updated kitchen')
    expect(normalizeLabel('near 123 Main St, 98101')).toBe('near # main st, #')
    expect(normalizeLabel('email someone@example.com')).toBe('email [email]')
    expect(normalizeLabel('see https://example.com/listing/9')).toBe('see [link]')
    expect(normalizeLabel('(555) 123-4567')).toBeNull()
  })

  it('cuts long labels to 60 characters', () => {
    const label = normalizeLabel('a very long description of a dream kitchen with an island and a pantry and more')!
    expect(label.length).toBeLessThanOrEqual(60)
    expect(label.endsWith('…')).toBe(true)
  })
})

describe('UsageLog', () => {
  it('keeps daily totals and shows a known-criterion label only after two searches', () => {
    let now = new Date('2026-12-10T23:00:00Z')
    const log = new UsageLog(memory(), () => now)
    log.record({ outcome: 'ok', fetches: ['live', 'cache'], unverified: [{ label: 'Quiet street', freeText: false }, { label: 'quiet street', freeText: false }] })
    log.record({ outcome: 'refused', fetches: [], unverified: [] })
    now = new Date('2026-12-11T01:00:00Z')
    log.record({ outcome: 'ok', fetches: ['stale-cache'], unverified: [{ label: 'quiet  street', freeText: false }, { label: 'within 1 mi of a park', freeText: false }] })
    log.record({ outcome: 'needs_clarification', fetches: [], unverified: [] })

    const days = log.days('2026-12-01')
    expect(days.map(d => d.day)).toEqual(['2026-12-11', '2026-12-10'])
    expect(days[1]).toMatchObject({ searches: 2, ok: 1, refused: 1, clarify: 0, fetches: { live: 1, cache: 1 } })
    expect(days[0]).toMatchObject({ searches: 2, ok: 1, clarify: 1, fetches: { 'stale-cache': 1 } })

    // "quiet street" came up in two searches (the repeat within one search counts once);
    // the park in one, so it stays hidden.
    expect(log.topUnverified('2026-12-01')).toEqual([{ label: 'quiet street', searches: 2 }])
  })

  it('counts free-text criteria but never stores the words, even a name or street with no digits', () => {
    const storage = memory()
    const log = new UsageLog(storage, () => new Date('2026-12-11T12:00:00Z'))
    const words = ['Near Jane Doe\'s house on Elm Street, Springfield', 'jane at example dot com', 'updated kitchen']
    for (let i = 0; i < 3; i++) {
      log.record({ outcome: 'ok', fetches: [], unverified: [...words.map(label => ({ label, freeText: true })), { label: 'quiet street', freeText: false }] })
    }
    expect(log.days('2026-12-01')[0]).toMatchObject({ searches: 3, freeTextCriteria: 9 })
    expect(log.topUnverified('2026-12-01')).toEqual([{ label: 'quiet street', searches: 3 }])

    const dump = JSON.stringify(storage.db.prepare('SELECT * FROM usage_unverified').all())
      + JSON.stringify(storage.db.prepare('SELECT * FROM usage_daily').all())
    for (const needle of ['jane', 'elm', 'springfield', 'example', 'kitchen']) expect(dump.toLowerCase()).not.toContain(needle)
  })

  it('migration 2 deletes the free-text labels version 1 stored, keeping their count and the known labels', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homes-usage-'))
    cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }))
    const file = path.join(dir, 'homes.sqlite')
    const secret = 'near jane doe\'s house on elm street, springfield'

    // A database as version 1 left it.
    const old = Storage.openFile(file)
    old.migrate(USAGE_NAMESPACE, usageMigrations.slice(0, 1))
    old.db.exec(`INSERT INTO usage_daily (day, searches, searches_ok) VALUES ('2026-12-10', 2, 2)`)
    old.db.prepare('INSERT INTO usage_unverified (day, label, free_text, searches) VALUES (?, ?, 1, 2)').run('2026-12-10', secret)
    old.db.prepare('INSERT INTO usage_unverified (day, label, free_text, searches) VALUES (?, ?, 0, 2)').run('2026-12-10', 'quiet street')
    old.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    old.close()
    expect(fs.readFileSync(file).includes(secret)).toBe(true)

    const storage = Storage.openFile(file)
    const log = new UsageLog(storage)
    expect(log.days('2026-12-01')[0]).toMatchObject({ day: '2026-12-10', searches: 2, freeTextCriteria: 2 })
    expect(log.topUnverified('2026-12-01')).toEqual([{ label: 'quiet street', searches: 2 }])
    const columns = (storage.db.prepare('PRAGMA table_info(usage_unverified)').all() as { name: string }[]).map(c => c.name)
    expect(columns).toEqual(['day', 'label', 'searches'])
    storage.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    storage.close()
    // The words are gone from the file itself, not just from the table.
    const bytes = Buffer.concat(fs.readdirSync(dir).map(f => fs.readFileSync(path.join(dir, f))))
    expect(bytes.includes(secret)).toBe(false)
  })

  it('stores no search on its own: only the two totals tables', () => {
    const storage = memory()
    new UsageLog(storage).record({ outcome: 'ok', fetches: ['fixture'], unverified: [] })
    const tables = (storage.db.prepare('SELECT name FROM sqlite_master WHERE type = \'table\' AND name LIKE \'usage%\' ORDER BY name').all() as { name: string }[]).map(t => t.name)
    expect(tables).toEqual(['usage_daily', 'usage_unverified'])
    const columns = (storage.db.prepare('PRAGMA table_info(usage_daily)').all() as { name: string }[]).map(c => c.name)
    expect(columns.join(' ')).not.toMatch(/ip|user|email|location|city/)
  })
})

describe('cacheHitRate', () => {
  it('counts fresh and stale cache answers against every lookup that needed RentCast', () => {
    expect(cacheHitRate({ 'live': 1, 'cache': 2, 'stale-cache': 1, 'fixture': 5, 'none': 0 })).toEqual({ hits: 3, lookups: 4, rate: 0.75 })
    expect(cacheHitRate({ 'live': 0, 'cache': 0, 'stale-cache': 0, 'fixture': 3, 'none': 0 }).rate).toBeNull()
  })
})

describe('RequestLedger.dailyCounts', () => {
  it('groups requests by UTC day and outcome', () => {
    const ledger = new RequestLedger(memory(), { monthlyCap: 50, dailyCap: 15 })
    const a = ledger.reserve(new Date('2026-12-10T10:00:00Z'), '/listings/sale', 'k1').id!
    ledger.settle(a, 'ok', { httpStatus: 200, resultCount: 3 })
    const b = ledger.reserve(new Date('2026-12-11T10:00:00Z'), '/listings/sale', 'k2').id!
    ledger.settle(b, 'error', { httpStatus: 500 })
    ledger.reserve(new Date('2026-12-11T11:00:00Z'), '/listings/sale', 'k3')
    expect(ledger.dailyCounts(new Date('2026-12-01T00:00:00Z'))).toEqual([
      { day: '2026-12-11', total: 2, ok: 0, error: 1, pending: 1 },
      { day: '2026-12-10', total: 1, ok: 1, error: 0, pending: 0 }
    ])
  })
})

describe('stats page', () => {
  it('records searches made through the search service and shows them with no personal data', async () => {
    const services = fixtureServices()
    cleanup.push(() => services.close())
    await searchHomes(services, seattle)
    await searchHomes(services, seattle)
    await searchHomes(services, { ...seattle, other_criteria: [], mentioned_protected_characteristics: ['religion'] })

    const html = renderStatsPage(collectStats({ dataMode: 'fixtures', rentcastEnabled: false, ...(services.usage ? { usage: services.usage } : {}) }))
    expect(html).toContain('fixtures mode')
    // The user's own words are counted (2 per search, 2 searches), never shown.
    expect(html).not.toContain('updated kitchen')
    expect(html).not.toContain('call me')
    expect(html).not.toContain('example.com')
    expect(html).not.toContain('555')
    expect(html).not.toMatch(/<script/i)
    expect(html).toContain('Not kept: users\' own words')
    const today = new Date().toISOString().slice(0, 10)
    expect(html).toMatch(new RegExp(`<td>${today}</td><td>3</td><td>2</td><td>1</td>.*<td>4</td></tr>`))
  })

  it('escapes labels', () => {
    const log = new UsageLog(memory())
    for (let i = 0; i < 2; i++) log.record({ outcome: 'ok', fetches: [], unverified: [{ label: '<img src=x onerror=alert(1)>', freeText: false }] })
    const html = renderStatsPage(collectStats({ dataMode: 'fixtures', rentcastEnabled: false, usage: log }))
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img src=x onerror=alert(#)&gt;')
  })

  it('shows RentCast requests against the caps in live mode', async () => {
    const body = loadFixtures().find(f => f.name === 'seattle-wa-sale')!.response.body
    const fetchStub: typeof fetch = async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    const config = loadConfig({ DATA_MODE: 'live', OVERPASS_ENABLED: 'false', RENTCAST_ENABLED: 'true', RENTCAST_API_KEY: 'test-key-not-real' })
    const services = liveServices(config, { storage: memory(), fetch: fetchStub })
    await searchHomes(services, seattle)
    await searchHomes(services, seattle)
    const snapshot = collectStats({ dataMode: 'live', rentcastEnabled: true, usage: services.usage!, ledger: services.ledger! })
    expect(snapshot.budget?.monthly).toEqual({ used: 1, cap: 50, remaining: 49 })
    expect(snapshot.budget?.daily).toEqual({ used: 1, cap: 15, remaining: 14 })
    expect(snapshot.days[0]!.fetches).toMatchObject({ live: 1, cache: 1 })
    const html = renderStatsPage(snapshot)
    expect(html).toContain('<strong>1 of 50</strong>')
    expect(html).toContain('<strong>1 of 15</strong>')
    expect(html).toContain('<strong>50%</strong>')
  })
})

async function serve(env: Record<string, string>, services?: AppServices): Promise<string> {
  const app = createApp(loadConfig({ LOG_MCP_REQUESTS: 'false', ...env }), services)
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const ACCESS_ENV = { ACCESS_TEAM_DOMAIN: 'example-team.cloudflareaccess.com', ACCESS_AUD: 'example-aud-tag-0123', MONITOR_HOST: 'homes-monitor.example.com' }

describe('/stats route', () => {
  it('does not exist unless STATS_ENABLED is on', async () => {
    expect(loadConfig({}).stats).toEqual({ enabled: false, requireAccessHeader: true, access: undefined, monitorHost: undefined })
    const base = await serve({})
    expect((await fetch(`${base}/stats`)).status).toBe(404)
  })

  it('refuses a request that did not come through Cloudflare Access, without fetching keys', async () => {
    const base = await serve({ STATS_ENABLED: 'true', ...ACCESS_ENV })
    const res = await hostRequest(base, '/stats', { host: ACCESS_ENV.MONITOR_HOST })
    expect(res.status).toBe(403)
    expect(res.body).not.toContain('Searches')
  })

  it('answers only on the exact path /stats', async () => {
    const base = await serve({ STATS_ENABLED: 'true', STATS_REQUIRE_ACCESS_HEADER: 'false' })
    expect((await fetch(`${base}/stats`)).status).toBe(200)
    expect((await fetch(`${base}/stats?x=1`)).status).toBe(200)
    for (const p of ['/STATS', '/Stats', '/stats/', '/Stats/', '/STATS/', '/stats/x']) {
      const res = await fetch(`${base}${p}`)
      expect(res.status, p).toBe(404)
      expect(await res.text(), p).not.toContain('Home search: usage')
    }
  })

  it('serves the page with no-store and a script-free CSP when the Access check is off', async () => {
    const base = await serve({ STATS_ENABLED: 'true', STATS_REQUIRE_ACCESS_HEADER: 'false' })
    const res = await fetch(`${base}/stats`)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('content-security-policy')).toContain('default-src \'none\'')
    expect(await res.text()).toContain('Home search: usage')
  })
})
