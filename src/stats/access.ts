import { createPublicKey, verify as verifySignature, type JsonWebKey, type KeyObject } from 'node:crypto'

// Verifies the Cloudflare Access token (the Cf-Access-Jwt-Assertion header) on /stats, with
// node:crypto only. A token passes when:
//
// - it is a compact JWT signed with RS256 by one of the team's current keys, fetched from
//   https://<team>.cloudflareaccess.com/cdn-cgi/access/certs and cached;
// - its issuer is that team domain, its audience includes the application's AUD tag;
// - it has not expired (and is not dated in the future).
//
// Anyone can send the header, so presence alone proves nothing; the signature does.

/** Returns the team's public signing keys (the `keys` array of the certs endpoint). */
export type AccessKeyFetcher = (certsUrl: string) => Promise<JsonWebKey[]>

export interface AccessSettings {
  /** The team's host, `<team>.cloudflareaccess.com`. */
  teamDomain: string
  /** The Access application's Audience (AUD) tag. */
  aud: string
}

export class AccessTokenError extends Error {}

/** Keys are refetched after this long, and on an unknown key id at most this often. */
export const KEY_CACHE_MS = 60 * 60 * 1000
export const KEY_REFETCH_MIN_MS = 60 * 1000
/** Clock skew allowed on exp, nbf and iat. */
export const CLOCK_SKEW_S = 60
const FETCH_TIMEOUT_MS = 5000

export function accessIssuer(teamDomain: string): string {
  return `https://${teamDomain}`
}

export function accessCertsUrl(teamDomain: string): string {
  return `${accessIssuer(teamDomain)}/cdn-cgi/access/certs`
}

/** The real fetcher. Tests inject their own: they never reach the network. */
export const fetchAccessKeys: AccessKeyFetcher = async (certsUrl) => {
  const res = await fetch(certsUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: 'error' })
  if (!res.ok) throw new Error(`certs endpoint answered ${res.status}`)
  const body = await res.json() as { keys?: unknown }
  if (!Array.isArray(body.keys)) throw new Error('certs endpoint returned no keys')
  return body.keys as JsonWebKey[]
}

function base64url(part: string): Buffer {
  if (!/^[A-Za-z0-9_-]*$/.test(part)) throw new AccessTokenError('token is not base64url')
  return Buffer.from(part, 'base64url')
}

function jsonPart(part: string, what: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(base64url(part).toString('utf8'))
  } catch (error) {
    if (error instanceof AccessTokenError) throw error
    throw new AccessTokenError(`token ${what} is not JSON`)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AccessTokenError(`token ${what} is not an object`)
  return value as Record<string, unknown>
}

export class AccessVerifier {
  private readonly issuer: string
  private readonly certsUrl: string
  private keys = new Map<string, KeyObject>()
  private fetchedAt = -Infinity
  private inFlight: Promise<void> | undefined

  constructor(
    private readonly settings: AccessSettings,
    private readonly fetchKeys: AccessKeyFetcher = fetchAccessKeys,
    private readonly now: () => number = () => Date.now()
  ) {
    this.issuer = accessIssuer(settings.teamDomain)
    this.certsUrl = accessCertsUrl(settings.teamDomain)
  }

  /** Resolves when the token is valid; throws AccessTokenError when it is not. */
  async verify(token: string): Promise<void> {
    const parts = token.split('.')
    if (parts.length !== 3) throw new AccessTokenError('token is not a compact JWT')
    const [h, p, s] = parts as [string, string, string]
    const header = jsonPart(h, 'header')
    if (header.alg !== 'RS256') throw new AccessTokenError('token algorithm is not RS256')
    if (typeof header.kid !== 'string' || header.kid === '') throw new AccessTokenError('token has no key id')
    const payload = jsonPart(p, 'payload')
    const signature = base64url(s)

    const key = await this.key(header.kid)
    if (!key) throw new AccessTokenError('token key id is not one of the team\'s keys')
    if (!verifySignature('sha256', Buffer.from(`${h}.${p}`, 'ascii'), key, signature)) {
      throw new AccessTokenError('token signature does not match')
    }

    if (payload.iss !== this.issuer) throw new AccessTokenError('token issuer is not this team')
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
    if (!aud.includes(this.settings.aud)) throw new AccessTokenError('token audience is not this application')
    const nowS = this.now() / 1000
    if (typeof payload.exp !== 'number') throw new AccessTokenError('token has no expiry')
    if (payload.exp + CLOCK_SKEW_S <= nowS) throw new AccessTokenError('token has expired')
    if (payload.nbf !== undefined && (typeof payload.nbf !== 'number' || payload.nbf - CLOCK_SKEW_S > nowS)) {
      throw new AccessTokenError('token is not valid yet')
    }
    if (payload.iat !== undefined && (typeof payload.iat !== 'number' || payload.iat - CLOCK_SKEW_S > nowS)) {
      throw new AccessTokenError('token is issued in the future')
    }
  }

  /** The key for `kid`: from the cache, refetched when stale or (rate-limited) when the id is new. */
  private async key(kid: string): Promise<KeyObject | undefined> {
    const age = this.now() - this.fetchedAt
    if (age >= KEY_CACHE_MS || (!this.keys.has(kid) && age >= KEY_REFETCH_MIN_MS)) await this.refresh()
    return this.keys.get(kid)
  }

  private async refresh(): Promise<void> {
    this.inFlight ??= (async () => {
      try {
        const jwks = await this.fetchKeys(this.certsUrl)
        const keys = new Map<string, KeyObject>()
        for (const jwk of jwks) {
          if (jwk.kty !== 'RSA' || typeof jwk.kid !== 'string') continue
          if (jwk.use !== undefined && jwk.use !== 'sig') continue
          try {
            keys.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }))
          } catch {
            // Skip a key node:crypto cannot read; the others still work.
          }
        }
        if (keys.size === 0) throw new Error('no usable RSA signing keys')
        this.keys = keys
        this.fetchedAt = this.now()
      } finally {
        this.inFlight = undefined
      }
    })()
    await this.inFlight
  }
}
