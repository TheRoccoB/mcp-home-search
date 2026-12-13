import { generateKeyPairSync, sign } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigError, describeConfig, loadConfig } from '../../src/config.js'
import { MailBudget } from '../../src/auth/index.js'
import { PhotoLedger } from '../../src/photos/index.js'
import { RequestLedger } from '../../src/rentcast/index.js'
import { fixtureServices, type AppServices } from '../../src/search/index.js'
import { createApp, monitorSources } from '../../src/server.js'
import {
  ACCESS_HEADER,
  UsageLog,
  collectLimits,
  collectMonitor,
  collectStats,
  formatDuration,
  renderStatsPage,
  type MonitorSources
} from '../../src/stats/index.js'
import { Storage } from '../../src/storage/index.js'
import { hostRequest } from '../helpers/hostRequest.js'

// The usage monitor: limits against caps, recent requests, the page, its JSON, and its hostname.
// Everything runs on in-memory databases and loopback; the Access keys are generated here.

const NOW = new Date('2026-12-12T12:00:00Z')
const HOUR = 60 * 60 * 1000
const MONITOR = 'homes-monitor.example.com'
const TEAM = 'example-team.cloudflareaccess.com'
const AUD = 'aud0123456789abcdef'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})

function memory(): Storage {
  const s = Storage.openInMemory()
  cleanup.push(() => s.close())
  return s
}

const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * HOUR)

/** A live-mode setup: RentCast caps 10/day and 20/month, photo caps 5/day and 8 in all. */
function live(): { storage: Storage, ledger: RequestLedger, photos: PhotoLedger, sources: MonitorSources } {
  const storage = memory()
  const ledger = new RequestLedger(storage, { dailyCap: 10, monthlyCap: 20 })
  const photos = new PhotoLedger(storage, { dailyCap: 5, totalCap: 8 })
  const sources: MonitorSources = {
    dataMode: 'live',
    rentcastEnabled: true,
    ledger,
    db: storage.db,
    usage: new UsageLog(storage, () => NOW),
    photos: { enabled: true, dailyCap: 5, totalCap: 8 }
  }
  return { storage, ledger, photos, sources }
}

describe('monitor settings', () => {
  const access = { STATS_ENABLED: 'true', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD }

  it('needs MONITOR_HOST while the page is on behind Access, and adds it to the allowed hosts', () => {
    expect(() => loadConfig(access)).toThrow(/MONITOR_HOST/)
    const config = loadConfig({ ...access, MONITOR_HOST: 'Homes-Monitor.Example.com' })
    expect(config.stats.monitorHost).toBe(MONITOR)
    expect(config.allowedHosts).toContain(MONITOR)
    // Local use (Access check off) works without it.
    expect(loadConfig({ STATS_ENABLED: 'true', STATS_REQUIRE_ACCESS_HEADER: 'false' }).stats.monitorHost).toBeUndefined()
  })

  it('never allows the monitor host while the page is off', () => {
    const config = loadConfig({ MONITOR_HOST: MONITOR })
    expect(config.allowedHosts).not.toContain(MONITOR)
  })

  it('refuses a monitor host that is also an app host, or not a hostname', () => {
    expect(() => loadConfig({ ...access, MONITOR_HOST: 'homes.roccobalsamo.com' })).toThrow(/its own hostname/)
    for (const bad of ['https://x.example.com', 'x.example.com/stats', '.example.com', 'a b']) {
      expect(() => loadConfig({ ...access, MONITOR_HOST: bad }), bad).toThrow(ConfigError)
    }
  })

  it('reads the alert webhook as a secret: https only, never echoed, masked in the config log', () => {
    expect(loadConfig({}).alerts.webhookUrl).toBeUndefined()
    expect(loadConfig({ ALERT_WEBHOOK_URL: '  ' }).alerts.webhookUrl).toBeUndefined()
    const hook = 'https://hooks.example.com/services/T000/B000/not-a-real-secret'
    const config = loadConfig({ ALERT_WEBHOOK_URL: hook })
    expect(config.alerts.webhookUrl).toBe(hook)
    expect(JSON.stringify(describeConfig(config))).not.toContain('not-a-real-secret')
    for (const bad of ['http://hooks.example.com/not-a-real-secret', 'not-a-real-secret']) {
      let message = ''
      try {
        loadConfig({ ALERT_WEBHOOK_URL: bad })
      } catch (error) {
        message = (error as Error).message
      }
      expect(message).toContain('ALERT_WEBHOOK_URL')
      expect(message).not.toContain('not-a-real-secret')
    }
  })

  it('takes the commit from GIT_COMMIT, else GIT_SHA, and ignores anything that is not one', () => {
    expect(loadConfig({}).commit).toBeUndefined()
    expect(loadConfig({ GIT_SHA: 'unknown' }).commit).toBeUndefined()
    expect(loadConfig({ GIT_SHA: 'ABCDEF1234567' }).commit).toBe('abcdef1234567')
    expect(loadConfig({ GIT_COMMIT: '0123456789abcdef', GIT_SHA: 'abcdef1234567' }).commit).toBe('0123456789abcdef')
  })
})

describe('collectLimits', () => {
  it('uses the ledgers\' own counts and says when the oldest request leaves the window', () => {
    const { ledger, photos, sources } = live()
    ledger.reserve(at(30), '/v1/listings/sale', 'k1') // outside 24 h, inside 31 days
    ledger.reserve(at(20), '/v1/listings/sale', 'k2')
    ledger.reserve(at(1), '/v1/listings/sale', 'k3')
    photos.reserve(at(2), 'listing-1')
    const limits = collectLimits(sources, NOW)
    const byId = Object.fromEntries(limits.map(l => [l.id, l]))
    const status = ledger.status(NOW)
    expect(byId['rentcast-daily']).toMatchObject({ used: status.daily.used, cap: 10, state: 'ok', windowLabel: 'last 24 hours' })
    expect(byId['rentcast-monthly']).toMatchObject({ used: status.monthly.used, cap: 20, state: 'ok', windowLabel: 'last 31 days' })
    expect(byId['rentcast-daily']!.used).toBe(2)
    expect(byId['rentcast-daily']!.freesInMs).toBe(4 * HOUR)
    expect(byId['photos-daily']).toMatchObject({ used: 1, cap: 5, freesInMs: 22 * HOUR })
    expect(byId['photos-total']).toMatchObject({ used: 1, cap: 8, window: 'all-time', freesInMs: null })
    expect(limits.some(l => l.service === 'mail')).toBe(false)
  })

  it('warns at 80% and says the limit is reached at 100%', () => {
    const { ledger, photos, sources } = live()
    for (let i = 0; i < 8; i++) ledger.reserve(at(1), '/v1/listings/sale', `k${i}`)
    for (let i = 0; i < 5; i++) photos.reserve(at(1), `listing-${i}`)
    const byId = Object.fromEntries(collectLimits(sources, NOW).map(l => [l.id, l]))
    expect(byId['rentcast-daily']).toMatchObject({ used: 8, state: 'warning', share: 0.8 })
    expect(byId['photos-daily']).toMatchObject({ used: 5, state: 'reached' })
    expect(collectMonitor(sources, NOW).overall).toBe('reached')
  })

  it('shows services as off in fixtures mode, and the login mail counter when login is on', () => {
    const mail = new MailBudget({ daily: 10, perAddress: 5, perIp: 20 }, () => NOW.getTime())
    for (let i = 0; i < 9; i++) mail.take(`person${i}@example.com`, '192.0.2.1')
    const limits = collectLimits({ dataMode: 'fixtures', rentcastEnabled: false, photos: { enabled: false, dailyCap: 5, totalCap: 8 }, mail }, NOW)
    expect(limits.filter(l => l.service !== 'mail').every(l => l.state === 'off')).toBe(true)
    expect(limits.find(l => l.id === 'mail-daily')).toMatchObject({ used: 9, cap: 10, state: 'warning', window: 'utc-day', freesInMs: 12 * HOUR })
  })
})

describe('recent requests', () => {
  it('lists both services newest first with fixed wording: no places, listing ids or raw errors', () => {
    const { ledger, photos, sources } = live()
    const a = ledger.reserve(at(3), '/v1/listings/sale', 'sale|city=Example City|state=ST|zip=00000')
    ledger.settle(a.id!, 'ok', { httpStatus: 200, resultCount: 12 })
    const b = ledger.reserve(at(2), '/v1/listings/rental/long-term', 'rental|lat=47.6|lng=-122.3')
    ledger.settle(b.id!, 'error', { note: 'TimeoutError: The operation was aborted due to timeout at 4821 Quillfeather Ln' })
    const c = ledger.reserve(at(1.5), '/v1/listings/sale', 'k')
    ledger.settle(c.id!, 'error', { httpStatus: 429, note: 'RentCast answered 429: {"message":"4821 Quillfeather Ln"}' })
    const p = photos.reserve(at(1), '4821-Quillfeather-Ln,-Example-City,-ST-00000')!
    photos.settle(p, 'error', { httpStatus: 200, note: 'thumbnail: too big' })
    photos.reserve(at(0.01), 'listing-pending')

    const recent = collectMonitor(sources, NOW).recent
    expect(recent.map(r => [r.service, r.what, r.outcome, r.httpStatus, r.note])).toEqual([
      ['Home photos', 'image search', 'pending', null, 'in progress'],
      ['Home photos', 'image search', 'failed', 200, 'thumbnail download failed'],
      ['RentCast', 'for-sale listings', 'failed', 429, 'HTTP 429'],
      ['RentCast', 'rental listings', 'failed', null, 'timeout'],
      ['RentCast', 'for-sale listings', 'ok', 200, '12 listings']
    ])
    const html = renderStatsPage(collectStats(sources, NOW))
    const json = JSON.stringify(collectMonitor(sources, NOW))
    for (const text of [html, json]) {
      for (const secret of ['Quillfeather', 'Example City', '47.6', 'ST-00000', 'zip=', 'listing-pending', 'operation was aborted']) {
        expect(text).not.toContain(secret)
      }
    }
  })

  it('keeps at most 20 rows', () => {
    const { storage, sources } = live()
    const roomy = new RequestLedger(storage, { dailyCap: 100, monthlyCap: 100 })
    for (let i = 0; i < 25; i++) roomy.reserve(at(25 - i), '/v1/listings/sale', `k${i}`)
    expect(collectMonitor(sources, NOW).recent).toHaveLength(20)
  })

  it('states what the places file covers instead of counting map requests', () => {
    const { sources } = live()
    expect(collectMonitor(sources, NOW).mapData).toBeNull()
    expect(collectMonitor({ ...sources, mapData: null }, NOW).mapData).toEqual({ installed: false })
    const info = { coverage: 'California', dataDate: '2026-11-30', schoolsNationwide: true }
    expect(collectMonitor({ ...sources, mapData: info }, NOW).mapData).toEqual({ installed: true, ...info })
    expect(collectMonitor({ dataMode: 'fixtures', rentcastEnabled: false, mapData: info }, NOW).mapData).toBeNull()
    const html = renderStatsPage(collectStats({ ...sources, mapData: info }, NOW))
    expect(html).toContain('Map data (places file on this server, no outbound requests): covers California, OpenStreetMap data from 2026-11-30; schools nationwide (NCES).')
    expect(renderStatsPage(collectStats({ ...sources, mapData: null }, NOW))).toContain('no places file is installed')
    expect(html).not.toMatch(/overpass/i)
  })
})

describe('the monitor page', () => {
  it('shows bars with text equivalents, the states, what users see at the limit, and refreshes itself', () => {
    const { ledger, photos, sources } = live()
    for (let i = 0; i < 8; i++) ledger.reserve(at(1), '/v1/listings/sale', `k${i}`)
    for (let i = 0; i < 5; i++) photos.reserve(at(1), `listing-${i}`)
    sources.usage!.record({ outcome: 'ok', fetches: ['live'], unverified: [] })
    const html = renderStatsPage(collectStats({ ...sources, commit: '0123456789abcdef0123' }, NOW))
    expect(html).toContain('<meta http-equiv="refresh" content="60">')
    expect(html).not.toMatch(/<script/i)
    expect(html).not.toMatch(/(src|href)="(https?:)?\/\//)
    expect(html).toContain('aria-label="RentCast listings, last 24 hours: 8 of 10 used (80%). Warning: 80% used."')
    expect(html).toContain('aria-label="Home photo lookups, last 24 hours: 5 of 5 used (100%). Limit reached."')
    expect(html).toContain('What users see now: Homes show a placeholder instead of a photo.')
    expect(html).toContain('The oldest counted request leaves the window in 23 h.')
    expect(html).toContain('<code>0123456789ab</code>')
    expect(html).toContain('Generated 2026-12-12 12:00:00 UTC')
    expect(html).toContain('Login-code mail is not shown: login is off')
    expect(html).toContain('title="2026-12-12: 1 searches"')
  })

  it('lists 14 days of searches, days without searches included', () => {
    const log = new UsageLog(memory(), () => NOW)
    log.record({ outcome: 'ok', fetches: [], unverified: [] })
    const days = collectMonitor({ dataMode: 'fixtures', rentcastEnabled: false, usage: log }, NOW).searchesPerDay
    expect(days).toHaveLength(14)
    expect(days[0]).toEqual({ day: '2026-11-29', searches: 0, listingsUnavailable: 0, rateLimited: 0 })
    expect(days[13]).toEqual({ day: '2026-12-12', searches: 1, listingsUnavailable: 0, rateLimited: 0 })
  })

  it('counts searches the listings service did not answer as their own outcome, inside the day\'s total', () => {
    const log = new UsageLog(memory(), () => NOW)
    log.record({ outcome: 'ok', fetches: ['live'], unverified: [] })
    log.record({ outcome: 'listings_unavailable', fetches: ['none', 'none'], unverified: [] })
    const days = collectMonitor({ dataMode: 'fixtures', rentcastEnabled: false, usage: log }, NOW).searchesPerDay
    expect(days[13]).toEqual({ day: '2026-12-12', searches: 2, listingsUnavailable: 1, rateLimited: 0 })
    expect(log.days('2026-12-01')[0]).toMatchObject({ searches: 2, ok: 1, unavailable: 1, refused: 0, clarify: 0, fetches: { live: 1, none: 2 } })
    const html = renderStatsPage(collectStats({ dataMode: 'fixtures', rentcastEnabled: false, usage: log }, NOW))
    expect(html).toContain('Searches where the listings service did not answer (nothing searched): 12-12: 1')
    expect(html).toContain('<th>Listings down</th>')
    expect(html).toContain('<td>2026-12-12</td><td>2</td><td>1</td><td>0</td><td>0</td><td>1</td>')
  })

  it('counts requests refused by the /mcp rate limit per day, without adding a search', () => {
    const log = new UsageLog(memory(), () => NOW)
    log.recordRateLimited()
    log.recordRateLimited()
    const days = collectMonitor({ dataMode: 'fixtures', rentcastEnabled: false, usage: log }, NOW).searchesPerDay
    expect(days[13]).toEqual({ day: '2026-12-12', searches: 0, listingsUnavailable: 0, rateLimited: 2 })
    expect(log.days('2026-12-01')).toEqual([])
  })

  it('formats durations', () => {
    expect(formatDuration(30_000)).toBe('under a minute')
    expect(formatDuration(42 * 60_000)).toBe('42 min')
    expect(formatDuration(5 * HOUR + 3 * 60_000)).toBe('5 h 3 min')
    expect(formatDuration(76 * HOUR)).toBe('3 d 4 h')
  })
})

// --- over HTTP, on the monitor's own hostname ---------------------------------------------------

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'kid-1', alg: 'RS256', use: 'sig' }

function accessToken(claims: Record<string, unknown> = {}): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const nowS = Math.floor(Date.now() / 1000)
  const head = enc({ alg: 'RS256', kid: 'kid-1', typ: 'JWT' })
  const body = enc({ iss: `https://${TEAM}`, aud: [AUD], exp: nowS + 600, iat: nowS - 5, nbf: nowS - 5, email: 'someone@example.com', ...claims })
  return `${head}.${body}.${sign('sha256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`
}

async function serve(env: Record<string, string>, services: AppServices = fixtureServices(), monitorDb?: Storage): Promise<string> {
  const config = loadConfig({ LOG_MCP_REQUESTS: 'false', STATS_ENABLED: 'true', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, MONITOR_HOST: MONITOR, ...env })
  const app = createApp(config, services, undefined, {
    ...(monitorDb ? { monitorDb: monitorDb.db } : {}),
    stats: { fetchAccessKeys: async () => [jwk] }
  })
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

describe('the monitor host', () => {
  it('serves the page and its JSON only with a verified Access token', async () => {
    const base = await serve({})
    const page = await hostRequest(base, '/stats', { host: MONITOR, headers: { [ACCESS_HEADER]: accessToken() } })
    expect(page.status).toBe(200)
    expect(page.body).toContain('Homes by Rocco: usage monitor')
    const json = await hostRequest(base, '/stats.json', { host: `${MONITOR}:443`, headers: { [ACCESS_HEADER]: accessToken() } })
    expect(json.status).toBe(200)
    expect(json.headers['content-type']).toContain('application/json')
    expect(json.headers['cache-control']).toBe('no-store')
    const body = JSON.parse(json.body) as { limits: { id: string }[], refreshSeconds: number }
    expect(body.limits.map(l => l.id)).toEqual(['rentcast-daily', 'rentcast-monthly', 'photos-daily', 'photos-total'])
    expect(body.refreshSeconds).toBe(60)

    const refused: Record<string, string>[] = [
      {},
      { [ACCESS_HEADER]: 'x' },
      { [ACCESS_HEADER]: accessToken({ aud: ['another-app'] }) },
      { [ACCESS_HEADER]: accessToken({ iss: 'https://other-team.cloudflareaccess.com' }) },
      { [ACCESS_HEADER]: accessToken({ exp: Math.floor(Date.now() / 1000) - 3600 }) }
    ]
    for (const headers of refused) {
      for (const path of ['/stats', '/stats.json']) {
        const res = await hostRequest(base, path, { host: MONITOR, headers })
        expect(res.status, path).toBe(403)
        // No details: neither the page nor why the token failed.
        expect(res.body).not.toMatch(/usage|audience|issuer|expired|limits/i)
      }
    }
  })

  it('serves nothing else on the monitor host, and not the monitor on any other host', async () => {
    const base = await serve({})
    const token = { [ACCESS_HEADER]: accessToken() }
    const root = await hostRequest(base, '/', { host: MONITOR, headers: token })
    expect(root.status).toBe(302)
    expect(root.headers.location).toBe('/stats')
    for (const path of ['/mcp', '/img/home/x', '/stats/', '/STATS', '/favicon.ico', '/login']) {
      expect((await hostRequest(base, path, { host: MONITOR, headers: token })).status, path).toBe(404)
    }
    expect((await hostRequest(base, '/mcp', { host: MONITOR, method: 'POST', headers: token })).status).toBe(404)
    expect((await hostRequest(base, '/stats', { host: MONITOR, method: 'POST', headers: token })).status).toBe(404)
    // The app's own hosts: the monitor paths do not exist there, while /mcp still answers.
    for (const host of ['127.0.0.1', 'localhost', 'homes.roccobalsamo.com']) {
      for (const path of ['/stats', '/stats.json']) {
        expect((await hostRequest(base, path, { host, headers: token })).status, `${host}${path}`).toBe(404)
      }
    }
    expect((await hostRequest(base, '/mcp', { host: 'localhost' })).status).toBe(405)
  })

  it('is refused by the Host check while the page is off', async () => {
    const app = createApp(loadConfig({ LOG_MCP_REQUESTS: 'false', MONITOR_HOST: MONITOR }), fixtureServices())
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    expect((await hostRequest(base, '/stats', { host: MONITOR })).status).toBe(403)
  })

  it('shows photo and RentCast numbers from the database it is given', async () => {
    const { storage, ledger, photos } = live()
    ledger.reserve(new Date(Date.now() - HOUR), '/v1/listings/sale', 'k')
    photos.reserve(new Date(Date.now() - HOUR), 'listing-1')
    const services: AppServices = { ...fixtureServices(), dataMode: 'live', ledger }
    const base = await serve({ DATA_MODE: 'live', RENTCAST_ENABLED: 'true', RENTCAST_API_KEY: 'test-key-not-real', HOME_PHOTOS_ENABLED: 'true', PUBLIC_BASE_URL: 'https://homes.example.com', SERPER_API_KEY: 'test-key-not-real', HOME_PHOTOS_DAILY_CAP: '5', HOME_PHOTOS_TOTAL_CAP: '8' }, services, storage)
    const json = JSON.parse((await hostRequest(base, '/stats.json', { host: MONITOR, headers: { [ACCESS_HEADER]: accessToken() } })).body) as { limits: { id: string, used: number, cap: number, state: string }[] }
    expect(json.limits.find(l => l.id === 'rentcast-daily')).toMatchObject({ used: 1, cap: 10, state: 'ok' })
    expect(json.limits.find(l => l.id === 'photos-daily')).toMatchObject({ used: 1, cap: 5, state: 'ok' })
  })

  it('builds the same sources for the page and the alerts', () => {
    const config = loadConfig({ GIT_SHA: 'abcdef1234567', ALERT_WEBHOOK_URL: 'https://hooks.example.com/x' })
    const sources = monitorSources(config, fixtureServices())
    expect(sources).toMatchObject({ dataMode: 'fixtures', commit: 'abcdef1234567', alertsConfigured: true })
  })
})
