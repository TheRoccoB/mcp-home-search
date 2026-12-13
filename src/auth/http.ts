import { isIP } from 'node:net'
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express'
import { toNodeHandler } from 'better-auth/node'
import { AUTH_BASE_PATH, CLIENT_IP_HEADER, CONSENT_PAGE_PATH, LOGIN_PAGE_PATH, type AuthRuntime } from './auth.js'
import { consentPageHtml, loginPageHtml, PAGE_CSP, PAGE_SCRIPT, PAGE_SCRIPT_PATH } from './pages.js'

// Express wiring for login. Mounted before express.json(): better-auth reads the raw body itself
// (JSON for registration, form-encoded for the token endpoint).

/**
 * The caller's IP. CF-Connecting-IP is trusted because the app listens on loopback behind the
 * Cloudflare tunnel; anything that can reach the port directly is already on the box.
 */
export function clientAddress(req: Request): string {
  const cf = req.headers['cf-connecting-ip']
  const fromCf = (Array.isArray(cf) ? cf[0] : cf)?.trim() ?? ''
  // Only a single, well-formed address: better-auth's rate limiter skips a request whose IP it
  // cannot parse, so a malformed header must not reach it.
  return isIP(fromCf) ? fromCf : (req.socket.remoteAddress ?? 'unknown')
}

/** Sets CLIENT_IP_HEADER to the caller's IP (clientAddress), replacing anything the caller sent. */
export function clientIp(): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    req.headers[CLIENT_IP_HEADER] = clientAddress(req)
    next()
  }
}

function webHeaders(req: Request): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) value.forEach(v => headers.append(name, v))
    else headers.set(name, value)
  }
  return headers
}

async function sendWebResponse(res: Response, response: globalThis.Response): Promise<void> {
  res.status(response.status)
  response.headers.forEach((value, name) => res.setHeader(name, value))
  res.send(Buffer.from(await response.arrayBuffer()))
}

const PAGE_HEADERS = {
  'Content-Security-Policy': PAGE_CSP,
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
}

/** OAuth endpoints, discovery documents, and the login and consent pages. */
export function mountAuthRoutes(app: Express, runtime: AuthRuntime): void {
  const handler = toNodeHandler(runtime.auth)
  app.all(`${AUTH_BASE_PATH}/{*rest}`, handler)

  // Discovery documents live at the origin root. The issuer is the origin, so RFC 8414 and OIDC
  // discovery need no path suffix; the protected resource metadata (RFC 9728) is served both at
  // the root and with the /mcp suffix, the two places clients look. better-auth answers all of them.
  for (const path of [
    '/.well-known/oauth-authorization-server',
    '/.well-known/openid-configuration',
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp'
  ]) {
    app.get(path, handler)
  }

  app.get(LOGIN_PAGE_PATH, (_req, res) => {
    res.set(PAGE_HEADERS).type('html').send(loginPageHtml())
  })
  app.get(CONSENT_PAGE_PATH, (_req, res) => {
    res.set(PAGE_HEADERS).type('html').send(consentPageHtml())
  })
  app.get(PAGE_SCRIPT_PATH, (_req, res) => {
    res.set({ 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' }).type('js').send(PAGE_SCRIPT)
  })
}

/** Lets a request through to /mcp only with a valid access token issued for this server. */
export function requireAccessToken(runtime: AuthRuntime): RequestHandler {
  const resourceUrl = new URL(runtime.resource)
  return (req: Request, res: Response, next: NextFunction) => {
    // Build the URL from the configured public origin, never from the Host header.
    const url = new URL(req.originalUrl, resourceUrl.origin)
    const request = new globalThis.Request(url, { method: req.method, headers: webHeaders(req) })
    runtime.verify(request).then(async (result) => {
      if (result.ok) {
        res.locals.authUserId = result.userId
        next()
        return
      }
      await sendWebResponse(res, result.response)
    }).catch(next)
  }
}

/**
 * MCP methods answered without a token while AUTH_LIST_TOOLS_WITHOUT_TOKEN is on. They reveal only
 * the server's name, the tool names, descriptions and schemas, and the static widget, all public in
 * the repo, and none of them runs a tool, reads stored data or spends anything. tools/call is not
 * here, and neither is anything else.
 */
export const DISCOVERY_METHODS: ReadonlySet<string> = new Set([
  'initialize',
  'notifications/initialized',
  'ping',
  'tools/list',
  'resources/list',
  'resources/templates/list',
  'resources/read'
])

/** `_meta` every tool carries while discovery is open: it needs an OAuth access token (OpenAI Apps SDK). */
export const OAUTH_TOOL_META = { securitySchemes: [{ type: 'oauth2' }] } as const

function rpcMessages(body: unknown): unknown[] {
  return Array.isArray(body) ? body : [body]
}

function isDiscoveryRequest(body: unknown): boolean {
  const messages = rpcMessages(body)
  return messages.length > 0 && messages.every((m) => {
    if (!m || typeof m !== 'object') return false
    const method = (m as { method?: unknown }).method
    return typeof method === 'string' && DISCOVERY_METHODS.has(method)
  })
}

/** The request's JSON-RPC id when it is a single tools/call, else undefined. */
function singleToolCallId(body: unknown): string | number | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined
  const m = body as { method?: unknown, id?: unknown }
  if (m.method !== 'tools/call') return undefined
  return typeof m.id === 'string' || typeof m.id === 'number' ? m.id : undefined
}

/**
 * /mcp with discovery open (AUTH_LIST_TOOLS_WITHOUT_TOKEN). Needs the parsed JSON body.
 * - A request carrying an Authorization header is checked exactly as by requireAccessToken.
 * - Without one, a request made only of discovery methods goes through, marked anonymous.
 * - Without one, a single tools/call gets the sign-in challenge: by default an error tool result
 *   with `_meta["mcp/www_authenticate"]` (OpenAI Apps SDK), or with `challenge: 'http-401'` the
 *   library's HTTP 401. No MCP server is built and no tool runs.
 * - Anything else without a token gets the library's 401, as before.
 */
export function requireAccessTokenExceptDiscovery(runtime: AuthRuntime, challenge: 'tool-result' | 'http-401'): RequestHandler {
  const withToken = requireAccessToken(runtime)
  const resourceUrl = new URL(runtime.resource)
  const metadataUrl = `${resourceUrl.origin}/.well-known/oauth-protected-resource${resourceUrl.pathname.replace(/\/$/, '')}`
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.headers.authorization !== undefined) {
      withToken(req, res, next)
      return
    }
    const body: unknown = req.body
    if (isDiscoveryRequest(body)) {
      res.locals.anonymous = true
      next()
      return
    }
    const id = singleToolCallId(body)
    if (id !== undefined && challenge === 'tool-result') {
      // OpenAI: "return an error result that includes _meta["mcp/www_authenticate"] and make sure
      // the value contains both an error and error_description parameter". The same challenge also
      // goes in the header, for clients that read it there.
      const value = `Bearer resource_metadata="${metadataUrl}", error="insufficient_scope", error_description="Sign in to use this tool"`
      res.status(200).set({ 'WWW-Authenticate': value, 'Cache-Control': 'no-store' }).json({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: 'Sign in to use Homes by Rocco: only invited email addresses can use it.' }],
          _meta: { 'mcp/www_authenticate': [value] },
          isError: true
        }
      })
      return
    }
    withToken(req, res, next)
  }
}
