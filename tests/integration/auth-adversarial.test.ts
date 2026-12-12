import { auth as runClientAuth } from '@modelcontextprotocol/sdk/client/auth.js'
import { afterEach, describe, expect, it } from 'vitest'
import { INVITED, startAuthServer, STRANGER, TestBrowser, TestOAuthProvider, type AuthTestServer } from '../helpers/authServer.js'

// Attacks on the login flow, from the adversarial review of the auth package. Each test is one way
// in that must stay shut.

const SEND = '/api/auth/email-otp/send-verification-otp'
const SIGN_IN = '/api/auth/sign-in/email-otp'

let server: AuthTestServer | undefined
afterEach(async () => {
  await server?.close()
  server = undefined
})

/** The stored login code for an address, if one exists (hashed, so only its presence is useful). */
async function storedCode(s: AuthTestServer, email: string): Promise<unknown> {
  const ctx = await s.runtime.auth.$context
  return ctx.internalAdapter.findVerificationValue(`sign-in-otp-${email}`)
}

describe('no guessable login code exists unless one was mailed', () => {
  it('creates no code when the per-address cap refuses the mail', async () => {
    server = await startAuthServer({ MAIL_PER_ADDRESS_DAILY: '0' })
    const res = await new TestBrowser(server.base).postJson(SEND, { email: INVITED, type: 'sign-in' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
    expect(server.codeFor(INVITED)).toBeUndefined()
    expect(await storedCode(server, INVITED)).toBeNull()
  })

  it('creates no code for an address off the allowlist', async () => {
    server = await startAuthServer()
    await new TestBrowser(server.base).postJson(SEND, { email: STRANGER, type: 'sign-in' })
    expect(await storedCode(server, STRANGER)).toBeNull()
  })

  it('creates no code of the other kinds (email verification, password reset)', async () => {
    server = await startAuthServer()
    const browser = new TestBrowser(server.base)
    for (const type of ['email-verification', 'forget-password']) {
      const res = await browser.postJson(SEND, { email: INVITED, type })
      expect(res.status).toBe(200)
      const ctx = await server.runtime.auth.$context
      expect(await ctx.internalAdapter.findVerificationValue(`${type}-otp-${INVITED}`), type).toBeNull()
    }
    expect(server.codeFor(INVITED)).toBeUndefined()
  })

  it('switches off the email-code endpoints this server does not use', async () => {
    server = await startAuthServer()
    const browser = new TestBrowser(server.base)
    for (const path of [
      '/api/auth/email-otp/check-verification-otp',
      '/api/auth/email-otp/verify-email',
      '/api/auth/email-otp/reset-password',
      '/api/auth/forget-password/email-otp',
      '/api/auth/email-otp/request-password-reset',
      '/api/auth/email-otp/change-email'
    ]) {
      const res = await browser.postJson(path, { email: INVITED, type: 'sign-in', otp: '123456', password: 'x'.repeat(12) })
      expect(res.status, path).toBe(404)
    }
    // The JWT plugin's session-token endpoint stays off too.
    expect((await browser.get(`${server.base}/api/auth/token`)).status).toBe(404)
  })
})

describe('allowlist matching', () => {
  it('refuses look-alike addresses: plus tags, Unicode case folding, padding, another domain', async () => {
    server = await startAuthServer({ ALLOWED_EMAILS: `${INVITED},kit.kestrel@example.com` })
    const [local = '', domain = ''] = INVITED.split('@')
    let n = 0
    for (const email of [
      `${local}+x@${domain}`,
      // U+212A KELVIN SIGN lowercases to an ASCII "k"; U+0430 is a Cyrillic look-alike of "a".
      'kit.kestrel@example.com'.replaceAll('k', '\u212A'),
      INVITED.replace('a', '\u0430'),
      ` ${INVITED}`,
      `${INVITED}.evil.example.net`,
      `${local}@sub.${domain}`
    ]) {
      const res = await new TestBrowser(server.base, `198.51.100.${++n}`).postJson(SEND, { email, type: 'sign-in' })
      expect(res.status === 200 || res.status === 400, email).toBe(true)
    }
    expect(server.logLines.filter(l => l.includes('Login code for'))).toEqual([])
  })

  it('accepts the listed address in any letter case, and mails the lowercase address', async () => {
    server = await startAuthServer()
    const res = await new TestBrowser(server.base).postJson(SEND, { email: INVITED.toUpperCase(), type: 'sign-in' })
    expect(res.status, server.logLines.join('\n')).toBe(200)
    expect(server.codeFor(INVITED)).toMatch(/^\d{6}$/)
  })
})

describe('guessing a login code', () => {
  it('kills a code after 3 wrong tries, even if the 4th is right', async () => {
    server = await startAuthServer()
    await new TestBrowser(server.base, '198.51.100.1').postJson(SEND, { email: INVITED, type: 'sign-in' })
    const code = server.codeFor(INVITED)!
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0')
    for (let i = 0; i < 3; i++) {
      const res = await new TestBrowser(server.base, `198.51.100.${10 + i}`).postJson(SIGN_IN, { email: INVITED, otp: wrong })
      expect(res.status).not.toBe(200)
    }
    const late = await new TestBrowser(server.base, '198.51.100.20').postJson(SIGN_IN, { email: INVITED, otp: code })
    expect(late.status).not.toBe(200)
  })

  it('rate-limits code attempts per client IP, including a malformed CF-Connecting-IP', async () => {
    server = await startAuthServer()
    for (const ip of ['198.51.100.30', '198.51.100.31, 198.51.100.32']) {
      const statuses: number[] = []
      for (let i = 0; i < 7; i++) {
        const res = await new TestBrowser(server.base, ip).postJson(SIGN_IN, { email: STRANGER, otp: '000000' })
        statuses.push(res.status)
      }
      expect(statuses, ip).toContain(429)
    }
  })

  it('counts IPv6 callers by /64 for the per-IP mail cap', async () => {
    server = await startAuthServer({ MAIL_PER_IP_DAILY: '1' })
    await new TestBrowser(server.base, '2001:db8:1:2::a').postJson(SEND, { email: INVITED, type: 'sign-in' })
    await new TestBrowser(server.base, '2001:db8:1:2::b').postJson(SEND, { email: 'second.person@example.com', type: 'sign-in' })
    expect(server.codeFor(INVITED)).toBeDefined()
    expect(server.codeFor('second.person@example.com')).toBeUndefined()
    expect(server.logLines.join('\n')).toContain('ip mail cap reached')
  })
})

describe('authorization requests', () => {
  it('refuses an authorization request without PKCE, or with the plain method', async () => {
    server = await startAuthServer()
    const provider = new TestOAuthProvider()
    expect(await runClientAuth(provider, { serverUrl: `${server.base}/mcp` })).toBe('REDIRECT')
    const noPkce = new URL(provider.authorizationUrl!)
    noPkce.searchParams.delete('code_challenge')
    noPkce.searchParams.delete('code_challenge_method')
    const plain = new URL(provider.authorizationUrl!)
    plain.searchParams.set('code_challenge_method', 'plain')
    for (const url of [noPkce, plain]) {
      const res = await new TestBrowser(server.base).get(url)
      const location = new URL(res.headers.get('location') ?? '/', server.base)
      expect(location.pathname).not.toBe('/login')
      expect(location.searchParams.get('error')).toBeTruthy()
      expect(location.searchParams.get('code')).toBeNull()
    }
  })

  it('does not let a self-registered client skip consent or PKCE', async () => {
    server = await startAuthServer()
    const register = (extra: Record<string, unknown>) => fetch(`${server!.base}/api/auth/oauth2/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'x',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        token_endpoint_auth_method: 'none',
        ...extra
      })
    })
    expect((await register({ skip_consent: true })).status).toBe(400)
    const res = await register({ require_pkce: false })
    if (res.ok) {
      const { client_id } = await res.json() as { client_id: string }
      const ctx = await server.runtime.auth.$context
      const row = await ctx.adapter.findOne<{ requirePKCE: boolean | null }>({ model: 'oauthClient', where: [{ field: 'clientId', value: client_id }] })
      expect(row?.requirePKCE).not.toBe(false)
    }
  })
})
