import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { BUNDLED_FIXTURES_DIR, ConfigError, describeConfig, loadConfig } from '../../src/config.js'
import { FIXTURES_DIR, loadFixtures } from '../../src/rentcast/index.js'

describe('loadConfig', () => {
  it('reads the map tile template: OpenStreetMap by default, empty for no map, and rejects a bad one', () => {
    expect(loadConfig({}).mapTileUrl).toBe('https://tile.openstreetmap.org/{z}/{x}/{y}.png')
    expect(loadConfig({ MAP_TILE_URL: '' }).mapTileUrl).toBeNull()
    expect(loadConfig({ MAP_TILE_URL: 'https://tiles.example.com/v1/{z}/{x}/{y}.png' }).mapTileUrl).toBe('https://tiles.example.com/v1/{z}/{x}/{y}.png')
    expect(loadConfig({ MAP_TILE_URL: 'http://127.0.0.1:9000/{z}/{x}/{y}.png' }).mapTileUrl).toContain('127.0.0.1')
    for (const bad of ['https://tiles.example.com/map.png', 'http://tiles.example.com/{z}/{x}/{y}.png', 'https://{z}.example.com/{x}/{y}.png', 'tiles/{z}/{x}/{y}']) {
      expect(() => loadConfig({ MAP_TILE_URL: bad }), bad).toThrow(ConfigError)
    }
  })

  it('has safe defaults: every paid feature off, caps at the free allowance', () => {
    const config = loadConfig({})
    expect(config.port).toBe(3000)
    expect(config.bindHost).toBe('127.0.0.1')
    // Development data by default: no key, no network, no spend.
    expect(config.dataMode).toBe('fixtures')
    expect(loadConfig({ DATA_MODE: 'live' }).dataMode).toBe('live')
    expect(() => loadConfig({ DATA_MODE: 'real' })).toThrow(ConfigError)
    expect(config.rentcast).toEqual({ enabled: false, apiKey: undefined, monthlyCap: 50, dailyCap: 15, billingDay: 11 })
    expect(config.streetView).toEqual({ enabled: false, apiKey: undefined, dailyCap: 300 })
    expect(config.photos).toEqual({ enabled: false, apiKey: undefined, dailyCap: 100, totalCap: 2000, perSearch: 12 })
    expect(config.auth).toEqual({
      required: false,
      allowedEmails: [],
      listToolsWithoutToken: false,
      toolCallChallenge: 'tool-result',
      mailMode: 'log',
      publicUrl: undefined,
      secret: undefined,
      smtp: undefined,
      mailCaps: { daily: 50, perAddress: 5, perIp: 10 }
    })
    expect(config.allowedHosts).toEqual(expect.arrayContaining([
      'localhost',
      'homes.roccobalsamo.com',
      'homes-dev.roccobalsamo.com'
    ]))
  })

  it('caps OpenStreetMap (Overpass) requests by default, well under the public instance\'s limits', () => {
    const config = loadConfig({})
    expect(config.overpass).toEqual({
      enabled: true,
      url: 'https://overpass-api.de/api/interpreter',
      hourlyCap: 150,
      dailyCap: 1000,
      maxRequestsPerSearch: 10,
      searchTimeoutMs: 12_000
    })
    const custom = loadConfig({ OVERPASS_HOURLY_CAP: '5', OVERPASS_DAILY_CAP: '0', OVERPASS_MAX_REQUESTS_PER_SEARCH: '3', OVERPASS_SEARCH_TIMEOUT_MS: '8000' })
    expect(custom.overpass).toMatchObject({ hourlyCap: 5, dailyCap: 0, maxRequestsPerSearch: 3, searchTimeoutMs: 8000 })
    expect(() => loadConfig({ OVERPASS_DAILY_CAP: '20000' })).toThrow(ConfigError)
    expect(() => loadConfig({ OVERPASS_SEARCH_TIMEOUT_MS: '600000' })).toThrow(ConfigError)
  })

  it('reads values from the environment', () => {
    const config = loadConfig({
      PORT: '8080',
      ALLOWED_HOSTS: 'Example.COM, .trycloudflare.com',
      RENTCAST_ENABLED: 'true',
      RENTCAST_API_KEY: '  test-key  ',
      RENTCAST_MONTHLY_CAP: '10',
      ALLOWED_EMAILS: 'a@example.com,B@example.com'
    })
    expect(config.port).toBe(8080)
    expect(config.allowedHosts).toEqual(['example.com', '.trycloudflare.com'])
    expect(config.rentcast).toEqual({ enabled: true, apiKey: 'test-key', monthlyCap: 10, dailyCap: 15, billingDay: 11 })
    expect(config.auth.allowedEmails).toEqual(['a@example.com', 'b@example.com'])
  })

  it('rejects bad values instead of guessing', () => {
    expect(() => loadConfig({ PORT: 'abc' })).toThrow(ConfigError)
    expect(() => loadConfig({ PORT: '70000' })).toThrow(ConfigError)
    expect(() => loadConfig({ RENTCAST_ENABLED: 'yes please' })).toThrow(ConfigError)
    expect(() => loadConfig({ RENTCAST_MONTHLY_CAP: '-1' })).toThrow(ConfigError)
    expect(() => loadConfig({ MAIL_MODE: 'carrier-pigeon' })).toThrow(ConfigError)
  })

  it('checks the auth settings only when they matter', () => {
    const on = { AUTH_REQUIRED: 'true', PUBLIC_URL: 'https://homes.example.com', AUTH_SECRET: 'x'.repeat(32), ALLOWED_EMAILS: 'a@example.com' }
    expect(loadConfig(on).auth.publicUrl).toBe('https://homes.example.com')
    expect(loadConfig({ ...on, PUBLIC_URL: 'https://homes.example.com/' }).auth.publicUrl).toBe('https://homes.example.com')
    expect(loadConfig({ ...on, PUBLIC_URL: 'http://localhost:3000' }).auth.publicUrl).toBe('http://localhost:3000')
    expect(() => loadConfig({ ...on, PUBLIC_URL: undefined })).toThrow(/PUBLIC_URL/)
    expect(() => loadConfig({ ...on, PUBLIC_URL: 'http://homes.example.com' })).toThrow(/https/)
    expect(() => loadConfig({ ...on, PUBLIC_URL: 'https://homes.example.com/mcp' })).toThrow(/origin/)
    expect(() => loadConfig({ ...on, AUTH_SECRET: 'short' })).toThrow(/AUTH_SECRET/)
    expect(() => loadConfig({ ...on, ALLOWED_EMAILS: '' })).toThrow(/ALLOWED_EMAILS/)
    expect(() => loadConfig({ MAIL_MODE: 'smtp' })).toThrow(/SMTP_HOST/)
    const smtp = loadConfig({ MAIL_MODE: 'smtp', SMTP_HOST: 'smtp.example.com', MAIL_FROM: 'noreply@example.com', SMTP_PASSWORD: 'pw' })
    expect(smtp.auth.smtp).toEqual({ host: 'smtp.example.com', port: 587, user: undefined, pass: 'pw', from: 'noreply@example.com' })
  })

  it('never shows secrets or the email allowlist when described', () => {
    const config = loadConfig({
      RENTCAST_API_KEY: 'rc-secret',
      STREET_VIEW_API_KEY: 'sv-secret',
      SERPER_API_KEY: 'serper-secret',
      ALLOWED_EMAILS: 'someone@example.com',
      AUTH_SECRET: 'auth-secret-value-0123456789abcdef',
      MAIL_MODE: 'smtp',
      SMTP_HOST: 'smtp.example.com',
      MAIL_FROM: 'noreply@example.com',
      SMTP_USER: 'smtp-user-name',
      SMTP_PASSWORD: 'smtp-secret'
    })
    const text = JSON.stringify(describeConfig(config))
    expect(text).not.toContain('rc-secret')
    expect(text).not.toContain('sv-secret')
    expect(text).not.toContain('serper-secret')
    expect(text).not.toContain('someone@example.com')
    expect(text).not.toContain('auth-secret-value')
    expect(text).not.toContain('smtp-secret')
    expect(text).not.toContain('smtp-user-name')
    expect(text).toContain('(set)')
  })

  it('refuses to start with home photos on unless live mode, PUBLIC_BASE_URL and SERPER_API_KEY are all set', () => {
    const ready = { HOME_PHOTOS_ENABLED: 'true', DATA_MODE: 'live', PUBLIC_BASE_URL: 'https://homes.example.com', SERPER_API_KEY: 'test-key-not-real' }
    expect(loadConfig(ready).photos).toEqual({ enabled: true, apiKey: 'test-key-not-real', dailyCap: 100, totalCap: 2000, perSearch: 12 })
    expect(() => loadConfig({ ...ready, DATA_MODE: 'fixtures' })).toThrow(/HOME_PHOTOS_ENABLED=true needs DATA_MODE=live/)
    expect(() => loadConfig({ ...ready, PUBLIC_BASE_URL: '' })).toThrow(/needs PUBLIC_BASE_URL/)
    expect(() => loadConfig({ ...ready, SERPER_API_KEY: '' })).toThrow(/needs SERPER_API_KEY/)
    // The key alone, flag off, is fine and turns nothing on.
    expect(loadConfig({ SERPER_API_KEY: 'test-key-not-real' }).photos.enabled).toBe(false)
    expect(() => loadConfig({ HOME_PHOTOS_DAILY_CAP: '-1' })).toThrow(ConfigError)
    expect(loadConfig({ HOME_PHOTOS_DAILY_CAP: '5', HOME_PHOTOS_TOTAL_CAP: '50', HOME_PHOTOS_PER_SEARCH: '3' }).photos)
      .toMatchObject({ dailyCap: 5, totalCap: 50, perSearch: 3 })
  })

  it('reads fixtures from the bundled directory unless FIXTURES_DIR names another one', () => {
    expect(loadConfig({}).fixturesDir).toBe(BUNDLED_FIXTURES_DIR)
    expect(BUNDLED_FIXTURES_DIR).toBe(FIXTURES_DIR)
    expect(fs.existsSync(path.join(BUNDLED_FIXTURES_DIR, 'austin-tx-sale.json'))).toBe(true)
    expect(loadConfig({ FIXTURES_DIR: '/srv/private-fixtures' }).fixturesDir).toBe('/srv/private-fixtures')
    expect(loadConfig({ FIXTURES_DIR: 'rel/dir' }).fixturesDir).toBe(path.resolve('rel/dir'))
    expect(() => loadFixtures('/nonexistent/fixtures-dir')).toThrow(/FIXTURES_DIR/)
  })
})
