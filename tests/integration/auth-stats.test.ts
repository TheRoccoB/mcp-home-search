// /stats and login together: the usage page is guarded by Cloudflare Access only, never by the
// app's own login, so turning login on must neither open it nor let a login token stand in for the
// Access check. No network: the Access keys are never fetched (every token here fails earlier).
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigError, loadConfig } from '../../src/config.js'
import { hostRequest } from '../helpers/hostRequest.js'
import { TEST_SECRET, startAuthServer, type AuthTestServer } from '../helpers/authServer.js'

const ACCESS = { ACCESS_TEAM_DOMAIN: 'example-team', ACCESS_AUD: 'example-aud-tag-0123', MONITOR_HOST: 'homes-monitor.example.com' }

let server: AuthTestServer | undefined
afterEach(async () => {
  await server?.close()
  server = undefined
})

describe('/stats with login on', () => {
  it('stays off by default: 404 even for a logged-in looking request', async () => {
    server = await startAuthServer()
    const res = await fetch(`${server.base}/stats`, { headers: { Authorization: 'Bearer anything' } })
    expect(res.status).toBe(404)
  })

  it('when turned on, still needs a valid Access token: no header, a bearer token or a forged header get 403', async () => {
    server = await startAuthServer({ STATS_ENABLED: 'true', ...ACCESS })
    const variants: Array<Record<string, string>> = [{}, { Authorization: 'Bearer some-login-token' }, { 'Cf-Access-Jwt-Assertion': 'not-a-jwt' }]
    for (const headers of variants) {
      const res = await hostRequest(server.base, '/stats', { host: ACCESS.MONITOR_HOST, headers })
      expect(res.status).toBe(403)
      expect(res.body).not.toContain('usage')
    }
    // Spelling variants never reach the page, and the login routes do not serve it either.
    for (const path of ['/stats/', '/STATS', '/api/auth/stats', '/login/../stats/']) {
      expect((await fetch(`${server.base}${path}`)).status).not.toBe(200)
      expect((await hostRequest(server.base, path, { host: ACCESS.MONITOR_HOST })).status).not.toBe(200)
    }
    // The monitor host serves nothing of the app: no /mcp, no login pages, no OAuth metadata.
    for (const path of ['/mcp', '/login', '/api/auth/get-session', '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource/mcp']) {
      expect((await hostRequest(server.base, path, { host: ACCESS.MONITOR_HOST })).status, path).toBe(404)
      expect((await hostRequest(server.base, path, { host: ACCESS.MONITOR_HOST, method: 'POST' })).status, path).toBe(404)
    }
    // And the page is not served on the app's own host, even with a token-looking header.
    expect((await fetch(`${server.base}/stats`, { headers: { 'Cf-Access-Jwt-Assertion': 'not-a-jwt' } })).status).toBe(404)
  })

  it('refuses to start with the Access check switched off while login is on', () => {
    expect(() => loadConfig({
      AUTH_REQUIRED: 'true',
      PUBLIC_URL: 'https://homes.example.com',
      AUTH_SECRET: TEST_SECRET,
      ALLOWED_EMAILS: 'casey.buyer@example.com',
      STATS_ENABLED: 'true',
      STATS_REQUIRE_ACCESS_HEADER: 'false'
    })).toThrow(ConfigError)
    // Without login (a local run) the switch still works.
    expect(loadConfig({ STATS_ENABLED: 'true', STATS_REQUIRE_ACCESS_HEADER: 'false' }).stats.requireAccessHeader).toBe(false)
  })
})
