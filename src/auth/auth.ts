import type { DatabaseSync } from 'node:sqlite'
import { betterAuth } from 'better-auth'
import { createAuthMiddleware, getIP } from 'better-auth/api'
import { getMigrations } from 'better-auth/db/migration'
import { emailOTP, jwt } from 'better-auth/plugins'
import { mcp, requireMcpAuth } from '@better-auth/mcp'
type JWTPayload = Parameters<Parameters<typeof requireMcpAuth>[1]>[1]
import type { AuthConfig } from '../config.js'
import { SERVER_TITLE } from '../version.js'
import { isAllowedEmail, maskEmail, normalizeEmail } from './allowlist.js'
import { MailBudget } from './mailBudget.js'
import type { LogLine, Mailer } from './mailer.js'
import { isAllowedRedirectUri } from './redirects.js'

// Login and access control, built on better-auth:
// - emailOTP: login by a code sent to an address on the ALLOWED_EMAILS list.
// - mcp (from @better-auth/mcp, itself built on @better-auth/oauth-provider): the OAuth 2.1
//   authorization server ChatGPT and Claude connect through (discovery metadata, dynamic client
//   registration, authorize with PKCE, token), plus RFC 9728 protected resource metadata.
// - jwt: signs the access tokens. Every access token carries this server's MCP URL as its audience,
//   and /mcp accepts only tokens whose audience is exactly that URL.

export const AUTH_BASE_PATH = '/api/auth'
export const LOGIN_PAGE_PATH = '/login'
export const CONSENT_PAGE_PATH = '/consent'
export const MCP_PATH = '/mcp'

/**
 * Header the Express app sets to the caller's IP (from CF-Connecting-IP, else the socket) after
 * removing any value the caller sent. better-auth's rate limiter and the mail caps read it.
 */
export const CLIENT_IP_HEADER = 'x-homes-client-ip'

const SEND_CODE_PATH = '/email-otp/send-verification-otp'

// emailOTP endpoints this server never uses. Each one would let a caller create or check a code
// outside the sign-in path the allowlist and mail caps guard, so they are switched off.
const UNUSED_EMAIL_OTP_PATHS = [
  '/email-otp/check-verification-otp',
  '/email-otp/verify-email',
  '/email-otp/request-password-reset',
  '/email-otp/reset-password',
  '/forget-password/email-otp',
  '/email-otp/request-email-change',
  '/email-otp/change-email'
]

export interface AuthDeps {
  config: AuthConfig & { publicUrl: string, secret: string }
  database: DatabaseSync
  mailer: Mailer
  budget?: MailBudget
  log?: LogLine
}

function buildAuth(deps: AuthDeps, budget: MailBudget, log: LogLine) {
  const { config } = deps
  const publicUrl = config.publicUrl
  const resource = `${publicUrl}${MCP_PATH}`

  return betterAuth({
    appName: SERVER_TITLE,
    baseURL: publicUrl,
    basePath: AUTH_BASE_PATH,
    secret: config.secret,
    database: deps.database,
    telemetry: { enabled: false },
    trustedOrigins: [publicUrl],
    // The JWT plugin's own /token route would hand out session JWTs signed with the access-token
    // key; the OAuth token endpoint is /oauth2/token.
    disabledPaths: ['/token', ...UNUSED_EMAIL_OTP_PATHS],
    emailAndPassword: { enabled: false },
    rateLimit: { enabled: true, window: 60, max: 60, storage: 'memory' },
    advanced: {
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
      useSecureCookies: publicUrl.startsWith('https:')
    },
    hooks: {
      // Runs before better-auth creates a login code. better-auth stores a fresh code on every send
      // request, whether or not a mail goes out, so the allowlist and the mail caps must refuse
      // here: a code that was created but never mailed could still be guessed, 3 tries at a time,
      // as often as the rate limiter allows. A refusal answers exactly like a real send.
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== SEND_CODE_PATH) return
        const body = (ctx.body ?? {}) as { email?: unknown, type?: unknown }
        const refuse = (why: string) => {
          // The caller chose parts of `why`; keep it to one printable line.
          log(`[auth] login code not created: ${why.replace(/[^\x20-\x7e]/g, '?').slice(0, 200)}`)
          return ctx.json({ success: true })
        }
        if (body.type !== 'sign-in') return refuse(`code type ${JSON.stringify(body.type) ?? 'none'} is not used here`)
        if (typeof body.email !== 'string') return refuse('no address given')
        // Checked as sent (isAllowedEmail refuses non-ASCII before any case folding), and as
        // better-auth will store and mail it: lowercased, not trimmed.
        const email = body.email.toLowerCase()
        if (email !== normalizeEmail(email) || !isAllowedEmail(body.email, config.allowedEmails)) {
          return refuse(`${maskEmail(email)} is not on the allowlist`)
        }
        const ip = (ctx.request ? getIP(ctx.request, ctx.context.options) : null) ?? 'unknown'
        const spend = budget.take(email, ip)
        if (!spend.ok) return refuse(`${spend.refusal} mail cap reached for ${maskEmail(email)}`)
        return undefined
      })
    },
    databaseHooks: {
      user: {
        create: {
          // Defense in depth: no account is ever created for an address off the list, even if a
          // code were somehow verified for it.
          before: user => Promise.resolve(isAllowedEmail(user.email, config.allowedEmails) ? undefined : false)
        }
      }
    },
    plugins: [
      jwt({ disableSettingJwtHeader: true, jwt: { issuer: publicUrl } }),
      emailOTP({
        otpLength: 6,
        expiresIn: 300,
        allowedAttempts: 3,
        storeOTP: 'hashed',
        rateLimit: { window: 60, max: 5 },
        sendVerificationOTP: ({ email, otp, type }) => {
          // The before hook above has already checked the allowlist and spent the mail budget.
          // Checked again here so no code is ever mailed off the list.
          if (type !== 'sign-in' || !isAllowedEmail(email, config.allowedEmails)) return Promise.resolve()
          // Not awaited: the answer must not take longer for an invited address (an SMTP round trip)
          // than for anyone else, or response times would reveal who is on the list.
          deps.mailer.sendLoginCode(email, otp).catch((error: unknown) => {
            log(`[auth] sending the login code to ${maskEmail(email)} failed: ${(error as Error).message}`)
          })
          return Promise.resolve()
        }
      }),
      mcp({
        resource,
        loginPage: LOGIN_PAGE_PATH,
        consentPage: CONSENT_PAGE_PATH,
        // ChatGPT and Claude register themselves (RFC 7591). Anyone may register a client, but a
        // client only gets a code after an allowlisted user logs in and approves it, and only
        // for one of the known connector redirect URIs.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: 'infer',
        validateRedirectUri: (uri, _registered, defaultResult) => defaultResult && isAllowedRedirectUri(uri),
        refreshTokenReuseInterval: 0
      })
    ]
  })
}

export type HomesAuth = ReturnType<typeof buildAuth>

export type VerifyResult =
  | { ok: true, claims: JWTPayload, userId: string }
  | { ok: false, response: Response }

export interface AuthRuntime {
  auth: HomesAuth
  /** The MCP URL every accepted access token must name as its audience. */
  resource: string
  issuer: string
  budget: MailBudget
  /**
   * Checks the bearer token on a request to /mcp: signature, issuer, expiry, audience equal to
   * `resource`, and that the user is still on the allowlist. On failure, `response` is the 401
   * (with an RFC 9728 WWW-Authenticate challenge) or 403 to send back.
   */
  verify(request: Request): Promise<VerifyResult>
}

/** Builds better-auth, creates or updates its tables, and returns the runtime the app needs. */
export async function createAuthRuntime(deps: AuthDeps): Promise<AuthRuntime> {
  const log = deps.log ?? (line => console.log(line))
  const budget = deps.budget ?? new MailBudget(deps.config.mailCaps)
  const auth = buildAuth(deps, budget, log)
  const { runMigrations } = await getMigrations(auth.options)
  await runMigrations()

  const resource = `${deps.config.publicUrl}${MCP_PATH}`
  const issuer = deps.config.publicUrl
  const verify = async (request: Request): Promise<VerifyResult> => {
    // A fresh guard per request, so concurrent requests never see each other's claims.
    let verified: JWTPayload | undefined
    const guarded = requireMcpAuth(auth, (_request, claims) => {
      verified = claims
      return new Response(null, { status: 204 })
    }, { resource, issuer })
    const response = await guarded(request)
    if (!verified) return { ok: false, response }
    const result = { claims: verified }
    const userId = typeof result.claims.sub === 'string' ? result.claims.sub : ''
    const ctx = await auth.$context
    const user = userId ? await ctx.internalAdapter.findUserById(userId) : null
    if (!user || !isAllowedEmail(user.email, deps.config.allowedEmails)) {
      return {
        ok: false,
        response: Response.json(
          { jsonrpc: '2.0', error: { code: -32001, message: 'This account may not use this server.' }, id: null },
          { status: 403 }
        )
      }
    }
    return { ok: true, claims: result.claims, userId }
  }

  return { auth, resource, issuer, budget, verify }
}
