import { isIP } from 'node:net'
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express'
import { toNodeHandler } from 'better-auth/node'
import { AUTH_BASE_PATH, CLIENT_IP_HEADER, CONSENT_PAGE_PATH, LOGIN_PAGE_PATH, type AuthRuntime } from './auth.js'
import { consentPageHtml, loginPageHtml, PAGE_CSP, PAGE_SCRIPT, PAGE_SCRIPT_PATH } from './pages.js'

// Express wiring for login. Mounted before express.json(): better-auth reads the raw body itself
// (JSON for registration, form-encoded for the token endpoint).

/**
 * Sets CLIENT_IP_HEADER to the caller's IP, replacing anything the caller sent. CF-Connecting-IP is
 * trusted because the app listens on loopback behind the Cloudflare tunnel; anything that can reach
 * the port directly is already on the box.
 */
export function clientIp(): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const cf = req.headers['cf-connecting-ip']
    const fromCf = (Array.isArray(cf) ? cf[0] : cf)?.trim() ?? ''
    // Only a single, well-formed address: better-auth's rate limiter skips a request whose IP it
    // cannot parse, so a malformed header must not reach it.
    const ip = isIP(fromCf) ? fromCf : (req.socket.remoteAddress ?? 'unknown')
    req.headers[CLIENT_IP_HEADER] = ip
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
