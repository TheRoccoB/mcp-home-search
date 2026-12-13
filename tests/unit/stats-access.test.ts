import { generateKeyPairSync, sign, type JsonWebKey, type KeyObject } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import express from 'express'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from '../../src/config.js'
import { createApp } from '../../src/server.js'
import {
  ACCESS_HEADER,
  AccessTokenError,
  AccessVerifier,
  KEY_CACHE_MS,
  KEY_REFETCH_MIN_MS,
  accessCertsUrl,
  registerStatsRoute,
  type AccessKeyFetcher
} from '../../src/stats/index.js'
import { hostRequest } from '../helpers/hostRequest.js'

// Every key here is generated in the test; the key fetcher is injected. No network.

const TEAM = 'example-team.cloudflareaccess.com'
const ISSUER = `https://${TEAM}`
const AUD = 'aud0123456789abcdef'
const MONITOR = 'homes-monitor.example.com'
const NOW = Date.parse('2026-12-11T12:00:00Z')
const nowS = NOW / 1000

function keyPair(kid: string): { kid: string, privateKey: KeyObject, jwk: JsonWebKey } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } }
}

const main = keyPair('kid-main')
const other = keyPair('kid-other')

function token(claims: Record<string, unknown>, opts: { key?: ReturnType<typeof keyPair>, kid?: string, alg?: string } = {}): string {
  const key = opts.key ?? main
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const head = enc({ alg: opts.alg ?? 'RS256', kid: opts.kid ?? key.kid, typ: 'JWT' })
  const body = enc(claims)
  const sig = sign('sha256', Buffer.from(`${head}.${body}`), key.privateKey).toString('base64url')
  return `${head}.${body}.${sig}`
}

const good = { iss: ISSUER, aud: [AUD], exp: nowS + 600, iat: nowS - 10, nbf: nowS - 10, email: 'someone@example.com' }

function fetcher(keys: () => JsonWebKey[]): AccessKeyFetcher & { calls: string[] } {
  const calls: string[] = []
  const f = (async (url: string) => {
    calls.push(url)
    return keys()
  }) as AccessKeyFetcher & { calls: string[] }
  f.calls = calls
  return f
}

describe('AccessVerifier', () => {
  it('accepts a token signed by a team key with the right issuer, audience and expiry', async () => {
    const f = fetcher(() => [main.jwk])
    const v = new AccessVerifier({ teamDomain: TEAM, aud: AUD }, f, () => NOW)
    await expect(v.verify(token(good))).resolves.toBeUndefined()
    await expect(v.verify(token({ ...good, aud: AUD }))).resolves.toBeUndefined()
    expect(f.calls).toEqual([accessCertsUrl(TEAM)])
    expect(f.calls[0]).toBe('https://example-team.cloudflareaccess.com/cdn-cgi/access/certs')
  })

  it.each([
    ['a non-JWT value', () => 'x'],
    ['a token signed by another key under a known kid', () => token(good, { key: other, kid: main.kid })],
    ['a token signed by an unknown key', () => token(good, { key: other })],
    ['a tampered payload', () => {
      const [h, , s] = token(good).split('.')
      return `${h}.${Buffer.from(JSON.stringify({ ...good, aud: ['other'] })).toString('base64url')}.${s}`
    }],
    ['alg none', () => token(good, { alg: 'none' })],
    ['alg HS256', () => token(good, { alg: 'HS256' })],
    ['the wrong issuer', () => token({ ...good, iss: 'https://other-team.cloudflareaccess.com' })],
    ['the wrong audience', () => token({ ...good, aud: ['another-app-aud'] })],
    ['no audience', () => token({ ...good, aud: undefined })],
    ['an expired token', () => token({ ...good, exp: nowS - 120 })],
    ['no expiry', () => token({ ...good, exp: undefined })],
    ['a token not valid yet', () => token({ ...good, nbf: nowS + 600 })]
  ])('rejects %s', async (_name, make) => {
    const v = new AccessVerifier({ teamDomain: TEAM, aud: AUD }, fetcher(() => [main.jwk, other.jwk].filter(k => k.kid === main.kid)), () => NOW)
    await expect(v.verify(make())).rejects.toBeInstanceOf(AccessTokenError)
  })

  it('caches the keys, refetches when they are old, and refetches on a new kid at most once a minute', async () => {
    let now = NOW
    let keys = [main.jwk]
    const f = fetcher(() => keys)
    const v = new AccessVerifier({ teamDomain: TEAM, aud: AUD }, f, () => now)
    await v.verify(token(good))
    await v.verify(token(good))
    expect(f.calls).toHaveLength(1)

    // A rotated key: an unknown kid within the first minute does not refetch, after it does.
    keys = [main.jwk, other.jwk]
    await expect(v.verify(token(good, { key: other }))).rejects.toBeInstanceOf(AccessTokenError)
    expect(f.calls).toHaveLength(1)
    now += KEY_REFETCH_MIN_MS
    await expect(v.verify(token({ ...good, exp: now / 1000 + 600 }, { key: other }))).resolves.toBeUndefined()
    expect(f.calls).toHaveLength(2)

    now += KEY_CACHE_MS
    await v.verify(token({ ...good, exp: now / 1000 + 600 }))
    expect(f.calls).toHaveLength(3)
  })

  it('fails closed when the keys cannot be fetched', async () => {
    const v = new AccessVerifier({ teamDomain: TEAM, aud: AUD }, async () => {
      throw new Error('certs unreachable')
    }, () => NOW)
    await expect(v.verify(token(good))).rejects.toThrow('certs unreachable')
  })
})

describe('Access config', () => {
  it('refuses to start with /stats on and the Access check on but no team domain or AUD', () => {
    expect(() => loadConfig({ STATS_ENABLED: 'true' })).toThrow(ConfigError)
    expect(() => loadConfig({ STATS_ENABLED: 'true' })).toThrow(/ACCESS_TEAM_DOMAIN and ACCESS_AUD/)
    expect(() => loadConfig({ STATS_ENABLED: 'true', ACCESS_TEAM_DOMAIN: TEAM })).toThrow(/ACCESS_AUD/)
    expect(() => loadConfig({ STATS_ENABLED: 'true', ACCESS_AUD: AUD })).toThrow(/ACCESS_TEAM_DOMAIN/)
  })

  it('needs neither while /stats is off or the check is off for local use', () => {
    expect(loadConfig({}).stats.access).toBeUndefined()
    expect(loadConfig({ STATS_ENABLED: 'true', STATS_REQUIRE_ACCESS_HEADER: 'false' }).stats.enabled).toBe(true)
  })

  it('accepts the team as a name, a host or an https URL, and rejects anything else', () => {
    for (const value of ['example-team', 'example-team.cloudflareaccess.com', 'https://Example-Team.cloudflareaccess.com/']) {
      expect(loadConfig({ STATS_ENABLED: 'true', ACCESS_TEAM_DOMAIN: value, ACCESS_AUD: AUD, MONITOR_HOST: MONITOR }).stats.access)
        .toEqual({ teamDomain: TEAM, aud: AUD })
    }
    for (const value of ['evil.example.com/x', 'team.evil.com', 'a b']) {
      expect(() => loadConfig({ ACCESS_TEAM_DOMAIN: value })).toThrow(ConfigError)
    }
    expect(() => loadConfig({ ACCESS_AUD: 'has spaces in it' })).toThrow(ConfigError)
  })
})

describe('/stats with Access verification', () => {
  const servers: Server[] = []
  afterEach(async () => {
    for (const s of servers.splice(0)) await new Promise<void>(resolve => s.close(() => resolve()))
  })

  async function serve(f: AccessKeyFetcher): Promise<string> {
    const config = loadConfig({ STATS_ENABLED: 'true', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, MONITOR_HOST: MONITOR })
    const app = express()
    registerStatsRoute(app, config, { dataMode: 'fixtures', rentcastEnabled: false }, { fetchAccessKeys: f, now: () => NOW })
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    servers.push(server)
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  it('serves the page for a valid token and refuses a header that is merely present', async () => {
    const base = await serve(fetcher(() => [main.jwk]))
    const ok = await hostRequest(base, '/stats', { host: MONITOR, headers: { [ACCESS_HEADER]: token(good) } })
    expect(ok.status).toBe(200)
    expect(ok.body).toContain('Homes by Rocco: usage')

    for (const value of ['x', 'token-checked-by-cloudflare', token({ ...good, aud: ['another-app-aud'] }), token(good, { key: other })]) {
      const res = await hostRequest(base, '/stats', { host: MONITOR, headers: { [ACCESS_HEADER]: value } })
      expect(res.status).toBe(403)
      expect(res.body).not.toContain('Homes by Rocco: usage')
    }
  })

  it('refuses /STATS and /stats/ even with a valid token', async () => {
    const base = await serve(fetcher(() => [main.jwk]))
    for (const p of ['/STATS', '/Stats/', '/stats/']) {
      expect((await hostRequest(base, p, { host: MONITOR, headers: { [ACCESS_HEADER]: token(good) } })).status, p).toBe(404)
    }
  })

  it('answers 503, not the page, when the keys cannot be fetched', async () => {
    const base = await serve(async () => {
      throw new Error('certs unreachable')
    })
    const res = await hostRequest(base, '/stats', { host: MONITOR, headers: { [ACCESS_HEADER]: token(good) } })
    expect(res.status).toBe(503)
    expect(res.body).not.toContain('Homes by Rocco: usage')
  })

  it('createApp with the real fetcher refuses a forged header without any network call', async () => {
    const app = createApp(loadConfig({ LOG_MCP_REQUESTS: 'false', STATS_ENABLED: 'true', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, MONITOR_HOST: MONITOR }))
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    servers.push(server)
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    // Not a JWT: refused before any key is needed.
    expect((await hostRequest(base, '/stats', { host: MONITOR, headers: { [ACCESS_HEADER]: 'x' } })).status).toBe(403)
  })
})
