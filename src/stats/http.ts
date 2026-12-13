import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import type { Config } from '../config.js'
import { hostnameOf } from '../hostCheck.js'
import { AccessTokenError, AccessVerifier, type AccessKeyFetcher } from './access.js'
import { collectStats, renderStatsPage, type StatsSources } from './page.js'

// /stats (the usage monitor) and /stats.json are meant to sit behind Cloudflare Access on their own
// hostname (MONITOR_HOST), not behind the app's own login. So:
//
// - STATS_ENABLED is off by default. With it off, neither exists (404) and MONITOR_HOST is not an
//   allowed host.
// - The page answers on exactly /stats and /stats.json: not /STATS, not /stats/ (Express would match
//   those by default, and an Access rule written for /stats might not cover them).
// - With MONITOR_HOST set, they answer only on that host, and that host answers nothing else: no
//   /mcp, no login pages, no images. `/` there redirects to /stats.
// - With the Access check on, the request must carry Cloudflare Access's Cf-Access-Jwt-Assertion
//   header, and the token in it must verify (signature against the team's keys, issuer, audience,
//   expiry; see access.ts). Anything else gets 403 with no details. Config refuses to start without
//   ACCESS_TEAM_DOMAIN, ACCESS_AUD and MONITOR_HOST while the check is on.
//   STATS_REQUIRE_ACCESS_HEADER=false drops the check, for viewing the page on your own machine.

export const STATS_PATH = '/stats'
export const STATS_JSON_PATH = '/stats.json'
export const ACCESS_HEADER = 'cf-access-jwt-assertion'

const COMMON_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
}

const HTML_HEADERS = {
  ...COMMON_HEADERS,
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': 'default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'; frame-ancestors \'none\''
}

const JSON_HEADERS = {
  ...COMMON_HEADERS,
  'Content-Type': 'application/json; charset=utf-8',
  'Content-Security-Policy': 'default-src \'none\'; frame-ancestors \'none\''
}

const FORBIDDEN = '<!doctype html><title>Forbidden</title><p>Forbidden.</p>'

export interface StatsRouteOptions {
  /** Fetches the Access team's public keys. Defaults to the real certs endpoint; tests inject one. */
  fetchAccessKeys?: AccessKeyFetcher
  /** Clock for token expiry, in milliseconds. */
  now?: () => number
}

function pathOf(req: Request): string {
  return req.originalUrl.split('?')[0] ?? ''
}

/**
 * The monitor host serves the monitor and nothing else. Register right after the Host check, before
 * every other route. Does nothing unless STATS_ENABLED and MONITOR_HOST are both set.
 */
export function registerMonitorHostGate(app: Express, config: Config): void {
  const monitorHost = config.stats.monitorHost
  if (!config.stats.enabled || !monitorHost) return
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (hostnameOf(req.headers.host ?? '') !== monitorHost) {
      next()
      return
    }
    const p = pathOf(req)
    const read = req.method === 'GET' || req.method === 'HEAD'
    if (read && (p === STATS_PATH || p === STATS_JSON_PATH)) {
      next()
      return
    }
    res.set(COMMON_HEADERS)
    if (read && p === '/') {
      res.redirect(302, STATS_PATH)
      return
    }
    res.status(404).type('text/plain').send('Not found')
  })
}

export function registerStatsRoute(app: Express, config: Config, sources: StatsSources, options: StatsRouteOptions = {}): void {
  if (!config.stats.enabled) return
  let verifier: AccessVerifier | undefined
  if (config.stats.requireAccessHeader) {
    // loadConfig refuses this combination already; this guards hand-built configs.
    if (!config.stats.access) throw new Error('/stats requires ACCESS_TEAM_DOMAIN and ACCESS_AUD while STATS_REQUIRE_ACCESS_HEADER is on')
    verifier = new AccessVerifier(config.stats.access, options.fetchAccessKeys, options.now)
  }
  const monitorHost = config.stats.monitorHost
  const router = express.Router({ caseSensitive: true, strict: true })

  const handler = (format: 'html' | 'json', path: string) => async (req: Request, res: Response) => {
    // Belt and braces: the exact path only, whatever the router settings, and only on the monitor host.
    if (pathOf(req) !== path || (monitorHost && hostnameOf(req.headers.host ?? '') !== monitorHost)) {
      res.status(404).end()
      return
    }
    res.set(format === 'html' ? HTML_HEADERS : JSON_HEADERS)
    const refuse = (status: number, html: string) => {
      if (format === 'html') res.status(status).send(html)
      else res.status(status).send(JSON.stringify({ error: status === 403 ? 'forbidden' : 'unavailable' }))
    }
    if (verifier) {
      const token = req.get(ACCESS_HEADER)
      if (!token) {
        refuse(403, FORBIDDEN)
        return
      }
      try {
        await verifier.verify(token)
      } catch (error) {
        if (error instanceof AccessTokenError) {
          // The reason goes to the log only, never to the client.
          console.warn('[stats] refused an Access token:', error.message)
          refuse(403, FORBIDDEN)
        } else {
          console.error('[stats] could not check the Access token', error instanceof Error ? error.message : error)
          refuse(503, '<!doctype html><title>Unavailable</title><p>Could not check the Cloudflare Access token.</p>')
        }
        return
      }
    }
    try {
      const stats = collectStats(sources)
      if (format === 'html') res.status(200).send(renderStatsPage(stats))
      else res.status(200).send(JSON.stringify(stats.monitor, null, 2))
    } catch (error) {
      console.error('[stats] could not build the page', error instanceof Error ? error.message : error)
      refuse(500, '<!doctype html><title>Error</title><p>Could not build the usage page.</p>')
    }
  }
  router.get(STATS_PATH, handler('html', STATS_PATH))
  router.get(STATS_JSON_PATH, handler('json', STATS_JSON_PATH))
  app.use(router)
}
