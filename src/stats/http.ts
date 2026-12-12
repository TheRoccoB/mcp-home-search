import express, { type Express, type Request, type Response } from 'express'
import type { Config } from '../config.js'
import { AccessTokenError, AccessVerifier, type AccessKeyFetcher } from './access.js'
import { collectStats, renderStatsPage, type StatsSources } from './page.js'

// /stats is meant to sit behind Cloudflare Access (the deploy route lists it as protected), not
// behind the app's own login. So:
//
// - STATS_ENABLED is off by default. With it off, /stats does not exist (404).
// - The page answers on exactly /stats: not /STATS, not /stats/ (Express would match those by
//   default, and an Access rule written for /stats might not cover them).
// - With it on, the request must carry Cloudflare Access's Cf-Access-Jwt-Assertion header, and the
//   token in it must verify (signature against the team's keys, issuer, audience, expiry; see
//   access.ts). Anything else gets 403. Config refuses to start without ACCESS_TEAM_DOMAIN and
//   ACCESS_AUD while the check is on. STATS_REQUIRE_ACCESS_HEADER=false drops the check, for
//   viewing the page on your own machine.

export const STATS_PATH = '/stats'
export const ACCESS_HEADER = 'cf-access-jwt-assertion'

const SECURITY_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': 'default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'; frame-ancestors \'none\''
}

const FORBIDDEN = '<!doctype html><title>Forbidden</title><p>This page is only served through Cloudflare Access.</p>'

export interface StatsRouteOptions {
  /** Fetches the Access team's public keys. Defaults to the real certs endpoint; tests inject one. */
  fetchAccessKeys?: AccessKeyFetcher
  /** Clock for token expiry, in milliseconds. */
  now?: () => number
}

export function registerStatsRoute(app: Express, config: Config, sources: StatsSources, options: StatsRouteOptions = {}): void {
  if (!config.stats.enabled) return
  let verifier: AccessVerifier | undefined
  if (config.stats.requireAccessHeader) {
    // loadConfig refuses this combination already; this guards hand-built configs.
    if (!config.stats.access) throw new Error('/stats requires ACCESS_TEAM_DOMAIN and ACCESS_AUD while STATS_REQUIRE_ACCESS_HEADER is on')
    verifier = new AccessVerifier(config.stats.access, options.fetchAccessKeys, options.now)
  }
  const router = express.Router({ caseSensitive: true, strict: true })
  router.get(STATS_PATH, async (req: Request, res: Response) => {
    // Belt and braces: the exact path only, whatever the router settings.
    if (req.originalUrl.split('?')[0] !== STATS_PATH) {
      res.status(404).end()
      return
    }
    res.set(SECURITY_HEADERS)
    if (verifier) {
      const token = req.get(ACCESS_HEADER)
      if (!token) {
        res.status(403).send(FORBIDDEN)
        return
      }
      try {
        await verifier.verify(token)
      } catch (error) {
        if (error instanceof AccessTokenError) {
          console.warn('[stats] refused an Access token:', error.message)
          res.status(403).send(FORBIDDEN)
        } else {
          console.error('[stats] could not check the Access token', error instanceof Error ? error.message : error)
          res.status(503).send('<!doctype html><title>Unavailable</title><p>Could not check the Cloudflare Access token.</p>')
        }
        return
      }
    }
    try {
      res.status(200).send(renderStatsPage(collectStats(sources)))
    } catch (error) {
      console.error('[stats] could not build the page', error instanceof Error ? error.message : error)
      res.status(500).send('<!doctype html><title>Error</title><p>Could not build the usage page.</p>')
    }
  })
  app.use(router)
}
