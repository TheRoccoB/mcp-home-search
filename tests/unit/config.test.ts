import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { BUNDLED_FIXTURES_DIR, ConfigError, describeConfig, loadConfig } from '../../src/config.js'
import { FIXTURES_DIR, loadFixtures } from '../../src/rentcast/index.js'

describe('loadConfig', () => {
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
    expect(config.auth).toEqual({ required: false, allowedEmails: [], mailMode: 'log' })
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

  it('never shows secrets or the email allowlist when described', () => {
    const config = loadConfig({
      RENTCAST_API_KEY: 'rc-secret',
      STREET_VIEW_API_KEY: 'sv-secret',
      ALLOWED_EMAILS: 'someone@example.com'
    })
    const text = JSON.stringify(describeConfig(config))
    expect(text).not.toContain('rc-secret')
    expect(text).not.toContain('sv-secret')
    expect(text).not.toContain('someone@example.com')
    expect(text).toContain('(set)')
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
