import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { auth as runClientAuth, discoverOAuthProtectedResourceMetadata } from '@modelcontextprotocol/sdk/client/auth.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { INVITED, startAuthServer, STRANGER, TestBrowser, TestOAuthProvider, type AuthTestServer } from '../helpers/authServer.js'

// The whole login flow against the local server, driven by the MCP SDK's own OAuth client:
// 401 with a challenge, discovery, dynamic registration, authorize with PKCE, the login code from
// the dev log, consent, token, and an authenticated MCP call.

const INIT = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } }
}

function postMcp(base: string, token?: string): Promise<Response> {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(INIT)
  })
}

function decodeJwt(token: string): Record<string, unknown> {
  const [, payload = ''] = token.split('.')
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>
}

/** Runs the browser part: follow the authorization URL, log in with the emailed code, approve. Returns the code. */
async function browserLogin(server: AuthTestServer, authorizationUrl: URL, email: string, ip?: string): Promise<string> {
  const browser = new TestBrowser(server.base, ip)
  const start = await browser.get(authorizationUrl)
  expect(start.status).toBe(302)
  const loginUrl = new URL(start.headers.get('location')!, server.base)
  expect(loginUrl.pathname).toBe('/login')
  const page = await browser.get(loginUrl)
  expect(page.status).toBe(200)
  expect(await page.text()).toContain('Log in to Homes by Rocco')

  const send = await browser.postJson('/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' })
  expect(send.status).toBe(200)
  const otp = server.codeFor(email)
  expect(otp, 'login code in the dev log').toMatch(/^\d{6}$/)

  const oauthQuery = loginUrl.search.slice(1)
  const signIn = await browser.postJson('/api/auth/sign-in/email-otp', { email, otp, oauth_query: oauthQuery })
  expect(signIn.status).toBe(200)
  const afterLogin = await signIn.json() as { url?: string }
  const consentUrl = new URL(afterLogin.url!, server.base)
  expect(consentUrl.pathname).toBe('/consent')

  const consent = await browser.postJson('/api/auth/oauth2/consent', { accept: true, oauth_query: consentUrl.search.slice(1) })
  expect(consent.status).toBe(200)
  const back = new URL((await consent.json() as { url: string }).url)
  expect(back.origin + back.pathname).toBe('http://127.0.0.1:9/callback')
  expect(back.searchParams.get('iss')).toBe(server.base)
  return back.searchParams.get('code')!
}

describe('login flow with AUTH_REQUIRED=true', () => {
  let server: AuthTestServer

  beforeAll(async () => {
    server = await startAuthServer()
  })
  afterAll(async () => {
    await server.close()
  })

  it('answers an unauthenticated /mcp call with 401 and an RFC 9728 challenge', async () => {
    const res = await postMcp(server.base)
    expect(res.status).toBe(401)
    const challenge = res.headers.get('www-authenticate') ?? ''
    expect(challenge).toMatch(/^Bearer /)
    expect(challenge).toContain(`resource_metadata="${server.base}/.well-known/oauth-protected-resource/mcp"`)
  })

  it('publishes protected resource and authorization server metadata', async () => {
    const prm = await discoverOAuthProtectedResourceMetadata(`${server.base}/mcp`)
    expect(prm.resource).toBe(`${server.base}/mcp`)
    expect(prm.authorization_servers).toEqual([server.base])

    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const res = await fetch(`${server.base}${path}`)
      expect(res.status).toBe(200)
      expect((await res.json() as { resource: string }).resource).toBe(`${server.base}/mcp`)
    }

    const as = await (await fetch(`${server.base}/.well-known/oauth-authorization-server`)).json() as Record<string, unknown>
    expect(as.issuer).toBe(server.base)
    expect(as.code_challenge_methods_supported).toEqual(['S256'])
    expect(as.registration_endpoint).toBe(`${server.base}/api/auth/oauth2/register`)
    expect(as.authorization_response_iss_parameter_supported).toBe(true)
    expect(as.token_endpoint_auth_methods_supported).toContain('none')
  })

  it('completes discovery, registration, PKCE authorize, login by code, token, and an authenticated MCP call', async () => {
    const provider = new TestOAuthProvider()
    const serverUrl = `${server.base}/mcp`

    // Discovery, dynamic client registration, and the PKCE authorization request.
    expect(await runClientAuth(provider, { serverUrl })).toBe('REDIRECT')
    const info = provider.clientInformation()
    expect(info?.client_id).toBeTruthy()
    const authorizationUrl = provider.authorizationUrl!
    expect(authorizationUrl.searchParams.get('code_challenge_method')).toBe('S256')
    expect(authorizationUrl.searchParams.get('code_challenge')).toBeTruthy()
    expect(authorizationUrl.searchParams.get('resource')).toBe(serverUrl)

    const code = await browserLogin(server, authorizationUrl, INVITED)

    // Token exchange with the PKCE verifier.
    expect(await runClientAuth(provider, { serverUrl, authorizationCode: code })).toBe('AUTHORIZED')
    const accessToken = provider.tokens()!.access_token
    const claims = decodeJwt(accessToken)
    // Bound to this server's MCP URL (plus the userinfo endpoint, because the openid scope was asked for).
    expect([claims.aud].flat()).toContain(serverUrl)
    expect(claims.iss).toBe(server.base)

    // The authenticated MCP call, through the SDK client and its auth provider.
    const client = new Client({ name: 'auth-test', version: '0.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(serverUrl), { authProvider: provider }))
    const tools = await client.listTools()
    expect(tools.tools.map(t => t.name)).toContain('search_homes')
    await client.close()

    // A refresh token comes with it, and refreshing rotates it and gives a working access token.
    const first = provider.tokens()!
    expect(first.refresh_token).toBeTruthy()
    expect(await runClientAuth(provider, { serverUrl })).toBe('AUTHORIZED')
    const refreshed = provider.tokens()!
    expect(refreshed.access_token).not.toBe(first.access_token)
    expect(refreshed.refresh_token).not.toBe(first.refresh_token)
    expect((await postMcp(server.base, refreshed.access_token)).status).toBe(200)

    // A code is single-use.
    await expect(runClientAuth(new TestOAuthProviderWith(provider), { serverUrl, authorizationCode: code })).rejects.toThrow()
  })

  it('rejects a token issued for another resource, a forged token, and garbage', async () => {
    // Signed with this server's own key and issuer, but for a different audience.
    const { token: otherAudience } = await server.runtime.auth.api.signJWT({
      body: { payload: { sub: 'someone', aud: 'https://other.example.com/mcp', azp: 'x', scope: 'openid' } }
    })
    const wrongAudience = await postMcp(server.base, otherAudience)
    expect(wrongAudience.status).toBe(401)
    expect(wrongAudience.headers.get('www-authenticate')).toContain('invalid_token')

    // A token from a second, unrelated server of the same kind (its own keys).
    const other = await startAuthServer()
    try {
      const { token: foreign } = await other.runtime.auth.api.signJWT({
        body: { payload: { sub: 'someone', aud: `${server.base}/mcp`, iss: server.base, azp: 'x' } }
      })
      expect((await postMcp(server.base, foreign)).status).toBe(401)
    } finally {
      await other.close()
    }

    expect((await postMcp(server.base, 'not-a-token')).status).toBe(401)
  })

  it('rejects a valid token for a user who is not (or no longer) on the allowlist', async () => {
    const { token } = await server.runtime.auth.api.signJWT({
      body: { payload: { sub: 'no-such-user', aud: `${server.base}/mcp`, azp: 'x' } }
    })
    expect((await postMcp(server.base, token)).status).toBe(403)
  })

  it('never sends a code to a redirect URI outside the known connector callbacks', async () => {
    const serverUrl = `${server.base}/mcp`
    // Registration itself is open (anyone may register), but authorize refuses the redirect.
    const evil = new TestOAuthProvider('https://evil.example.com/callback')
    expect(await runClientAuth(evil, { serverUrl })).toBe('REDIRECT')
    const refused = await new TestBrowser(server.base).get(evil.authorizationUrl!)
    expect(refused.status).toBe(302)
    const location = new URL(refused.headers.get('location')!, server.base)
    expect(location.origin).toBe(server.base)
    expect(location.searchParams.get('error')).toBe('invalid_redirect')

    // ChatGPT's and Claude's callbacks go on to the login page.
    for (const callback of ['https://chatgpt.com/connector_platform_oauth_redirect', 'https://claude.ai/api/mcp/auth_callback']) {
      const connector = new TestOAuthProvider(callback)
      expect(await runClientAuth(connector, { serverUrl })).toBe('REDIRECT')
      const res = await new TestBrowser(server.base).get(connector.authorizationUrl!)
      expect(new URL(res.headers.get('location')!, server.base).pathname).toBe('/login')
    }
  })

  it('refuses an authorization request for another resource', async () => {
    const provider = new TestOAuthProvider()
    expect(await runClientAuth(provider, { serverUrl: `${server.base}/mcp` })).toBe('REDIRECT')
    const url = new URL(provider.authorizationUrl!)
    url.searchParams.set('resource', 'https://other.example.com/mcp')
    const res = await new TestBrowser(server.base).get(url)
    const location = new URL(res.headers.get('location') ?? '/', server.base)
    expect(location.pathname).not.toBe('/login')
    expect(location.searchParams.get('code')).toBeNull()
  })

  it('sends no code to an address that is not on the allowlist, and answers the same way', async () => {
    const browser = new TestBrowser(server.base, '203.0.113.50')
    const before = server.logLines.length
    const res = await browser.postJson('/api/auth/email-otp/send-verification-otp', { email: STRANGER, type: 'sign-in' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
    expect(server.codeFor(STRANGER)).toBeUndefined()
    expect(server.logLines.slice(before).join('\n')).toContain('not on the allowlist')

    // Guessing a code gets nowhere either.
    const signIn = await browser.postJson('/api/auth/sign-in/email-otp', { email: STRANGER, otp: '123456' })
    expect(signIn.status).not.toBe(200)
  })
})

// Wraps a provider so a second exchange starts from the same client registration and verifier.
class TestOAuthProviderWith extends TestOAuthProvider {
  constructor(private readonly from: TestOAuthProvider) {
    super(from.redirectUrl)
    this.saveClientInformation(from.clientInformation()!)
    this.saveCodeVerifier(from.codeVerifier())
  }
}

describe('login-code mail caps', () => {
  it('holds the per-address cap', async () => {
    const server = await startAuthServer({ MAIL_PER_ADDRESS_DAILY: '2' })
    try {
      const count = () => server.logLines.filter(l => l.includes('Login code for')).length
      for (let i = 0; i < 3; i++) {
        const res = await new TestBrowser(server.base, `198.51.100.${i + 1}`)
          .postJson('/api/auth/email-otp/send-verification-otp', { email: INVITED, type: 'sign-in' })
        expect(res.status).toBe(200)
      }
      expect(count()).toBe(2)
      expect(server.logLines.join('\n')).toContain('address mail cap reached')
    } finally {
      await server.close()
    }
  })

  it('holds the per-IP cap', async () => {
    const server = await startAuthServer({ MAIL_PER_IP_DAILY: '1' })
    try {
      const browser = new TestBrowser(server.base, '198.51.100.77')
      await browser.postJson('/api/auth/email-otp/send-verification-otp', { email: INVITED, type: 'sign-in' })
      await browser.postJson('/api/auth/email-otp/send-verification-otp', { email: 'second.person@example.com', type: 'sign-in' })
      expect(server.codeFor(INVITED)).toBeDefined()
      expect(server.codeFor('second.person@example.com')).toBeUndefined()
      expect(server.logLines.join('\n')).toContain('ip mail cap reached')
      // Another IP still gets its code.
      await new TestBrowser(server.base, '198.51.100.78')
        .postJson('/api/auth/email-otp/send-verification-otp', { email: 'second.person@example.com', type: 'sign-in' })
      expect(server.codeFor('second.person@example.com')).toBeDefined()
    } finally {
      await server.close()
    }
  })

  it('holds the daily cap across addresses and IPs', async () => {
    const server = await startAuthServer({ MAIL_DAILY_CAP: '1' })
    try {
      await new TestBrowser(server.base, '198.51.100.1')
        .postJson('/api/auth/email-otp/send-verification-otp', { email: INVITED, type: 'sign-in' })
      await new TestBrowser(server.base, '198.51.100.2')
        .postJson('/api/auth/email-otp/send-verification-otp', { email: 'second.person@example.com', type: 'sign-in' })
      expect(server.codeFor(INVITED)).toBeDefined()
      expect(server.codeFor('second.person@example.com')).toBeUndefined()
      expect(server.logLines.join('\n')).toContain('daily mail cap reached')
    } finally {
      await server.close()
    }
  })
})
