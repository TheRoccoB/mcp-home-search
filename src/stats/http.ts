import type { Express, Request, Response } from 'express'
import type { Config } from '../config.js'
import { collectStats, renderStatsPage, type StatsSources } from './page.js'

// /stats is meant to sit behind Cloudflare Access (the deploy route lists it as protected), not
// behind the app's own login. So:
//
// - STATS_ENABLED is off by default. With it off, /stats does not exist (404).
// - With it on, a request without Cloudflare Access's Cf-Access-Jwt-Assertion header gets 403.
//   That header is added by Cloudflare only after Access lets someone in, so this catches a missing
//   Access rule. It is a tripwire, not authentication: the token itself is not verified here.
//   Only turn the flag on where the app listens on loopback behind the tunnel and Access protects
//   /stats. STATS_REQUIRE_ACCESS_HEADER=false drops the check, for viewing the page locally.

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

export function registerStatsRoute(app: Express, config: Config, sources: StatsSources): void {
  if (!config.stats.enabled) return
  app.get(STATS_PATH, (req: Request, res: Response) => {
    res.set(SECURITY_HEADERS)
    if (config.stats.requireAccessHeader && !req.get(ACCESS_HEADER)) {
      res.status(403).send('<!doctype html><title>Forbidden</title><p>This page is only served through Cloudflare Access.</p>')
      return
    }
    try {
      res.status(200).send(renderStatsPage(collectStats(sources)))
    } catch (error) {
      console.error('[stats] could not build the page', error instanceof Error ? error.message : error)
      res.status(500).send('<!doctype html><title>Error</title><p>Could not build the usage page.</p>')
    }
  })
}
