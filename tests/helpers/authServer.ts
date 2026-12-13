import http, { type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import { createAuthFromConfig, type AuthRuntime } from '../../src/auth/index.js'
import { loadConfig, type Config } from '../../src/config.js'
import type { AppServices } from '../../src/search/index.js'
import { createApp } from '../../src/server.js'
import { Storage } from '../../src/storage/index.js'

// A local server with AUTH_REQUIRED on, mail in log mode, and an in-memory database. The log lines
// are captured so a test can read the login code the way a developer would read the server log.

export const TEST_SECRET = 'test-secret-not-real-0123456789abcdef'
export const INVITED = 'casey.buyer@example.com'
export const STRANGER = 'stranger@example.com'

export interface AuthTestServer {
  base: string
  runtime: AuthRuntime
  logLines: string[]
  /** The newest login code printed for an address (masked in the log, so matched by prefix). */
  codeFor(email: string): string | undefined
  close(): Promise<void>
}

export async function startAuthServer(
  env: Record<string, string> = {},
  makeServices?: (config: Config) => AppServices
): Promise<AuthTestServer> {
  const server: Server = http.createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const config = loadConfig({
    LOG_MCP_REQUESTS: 'false',
    AUTH_REQUIRED: 'true',
    PUBLIC_URL: base,
    AUTH_SECRET: TEST_SECRET,
    ALLOWED_EMAILS: `${INVITED},second.person@example.com`,
    MAIL_MODE: 'log',
    ...env
  })
  const logLines: string[] = []
  const storage = Storage.openInMemory()
  const auth = await createAuthFromConfig(config, { storage, log: line => logLines.push(line) })
  if (!auth) throw new Error('auth should be on')
  server.on('request', createApp(config, makeServices?.(config), auth.runtime))

  const codeFor = (email: string): string | undefined => {
    const [local = '', domain = ''] = email.toLowerCase().split('@')
    const masked = `${local.slice(0, 2)}***@${domain}`
    for (let i = logLines.length - 1; i >= 0; i--) {
      const m = /Login code for (\S+): (\d{6})$/.exec(logLines[i]!)
      if (m && m[1] === masked) return m[2]
    }
    return undefined
  }

  return {
    base,
    runtime: auth.runtime,
    logLines,
    codeFor,
    close: async () => {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
      storage.close()
    }
  }
}

/** An in-memory OAuth client for the MCP SDK: it records the authorization URL instead of opening a browser. */
export class TestOAuthProvider implements OAuthClientProvider {
  authorizationUrl: URL | undefined
  private info: OAuthClientInformationMixed | undefined
  private saved: OAuthTokens | undefined
  private verifier = ''

  constructor(readonly redirectUrl: string = 'http://127.0.0.1:9/callback') {}

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Test MCP client',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none'
    }
  }

  clientInformation() { return this.info }
  saveClientInformation(info: OAuthClientInformationMixed) { this.info = info }
  tokens() { return this.saved }
  saveTokens(tokens: OAuthTokens) { this.saved = tokens }
  redirectToAuthorization(url: URL) { this.authorizationUrl = url }
  saveCodeVerifier(verifier: string) { this.verifier = verifier }
  codeVerifier() { return this.verifier }
}

/** A minimal browser: one cookie jar, and the Origin header a same-origin page would send. */
export class TestBrowser {
  private cookies = new Map<string, string>()

  constructor(private readonly base: string, private readonly ip = '203.0.113.10') {}

  private cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ')
  }

  private remember(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair = ''] = line.split(';')
      const i = pair.indexOf('=')
      if (i > 0) this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim())
    }
  }

  /**
   * A top-level navigation. fetch() always sends Sec-Fetch-Mode: cors, so this uses node:http to
   * send what a browser sends when following a link.
   */
  async get(url: string | URL): Promise<Response> {
    const res = await new Promise<Response>((resolve, reject) => {
      const req = http.request(url, {
        method: 'GET',
        headers: {
          'Cookie': this.cookieHeader(),
          'CF-Connecting-IP': this.ip,
          'Accept': 'text/html',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Dest': 'document'
        }
      }, (incoming) => {
        const chunks: Buffer[] = []
        incoming.on('data', (c: Buffer) => chunks.push(c))
        incoming.on('end', () => {
          const headers = new Headers()
          for (const [k, v] of Object.entries(incoming.headers)) {
            if (v === undefined) continue
            if (Array.isArray(v)) v.forEach(x => headers.append(k, x))
            else headers.set(k, String(v))
          }
          const status = incoming.statusCode ?? 0
          resolve(new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), { status, headers }))
        })
      })
      req.on('error', reject)
      req.end()
    })
    this.remember(res)
    return res
  }

  async postJson(path: string, body: unknown): Promise<Response> {
    const res = await fetch(new URL(path, this.base), {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Origin': this.base,
        'Cookie': this.cookieHeader(),
        'CF-Connecting-IP': this.ip
      },
      body: JSON.stringify(body)
    })
    this.remember(res)
    return res
  }
}

/**
 * Runs the whole login (registration, PKCE authorize, emailed code, consent, token) for `email`
 * and returns the access token.
 */
export async function loginForToken(server: AuthTestServer, email: string = INVITED): Promise<string> {
  const { auth } = await import('@modelcontextprotocol/sdk/client/auth.js')
  const provider = new TestOAuthProvider()
  const serverUrl = `${server.base}/mcp`
  if (await auth(provider, { serverUrl }) !== 'REDIRECT') throw new Error('expected a redirect to log in')
  const browser = new TestBrowser(server.base)
  const start = await browser.get(provider.authorizationUrl!)
  const loginUrl = new URL(start.headers.get('location')!, server.base)
  await browser.postJson('/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' })
  const signIn = await browser.postJson('/api/auth/sign-in/email-otp', { email, otp: server.codeFor(email), oauth_query: loginUrl.search.slice(1) })
  const consentUrl = new URL((await signIn.json() as { url: string }).url, server.base)
  const consent = await browser.postJson('/api/auth/oauth2/consent', { accept: true, oauth_query: consentUrl.search.slice(1) })
  const code = new URL((await consent.json() as { url: string }).url).searchParams.get('code')!
  if (await auth(provider, { serverUrl, authorizationCode: code }) !== 'AUTHORIZED') throw new Error('token exchange failed')
  return provider.tokens()!.access_token
}
