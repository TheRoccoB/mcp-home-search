// Home images served by this server, so a paid API key never reaches the browser and every image
// request can be counted against this server's own daily cap.
//
// Street View is OFF by default (STREET_VIEW_ENABLED=false). While it is off the route answers 404
// and the widget shows a placeholder. The Google call is deliberately not built yet: with the flag
// on, the route answers 501 until the maintainer has created the key and its quota and the fetch,
// counter and cap are added here. The widget falls back to the placeholder on any image error.
import type { Express, Request, Response } from 'express'
import type { Config } from './config.js'

/** Path prefix of the Street View route; the home id follows it. */
export const STREET_VIEW_PATH = '/img/streetview'

export function registerImageRoutes(app: Express, config: Pick<Config, 'streetView'>): void {
  app.get(`${STREET_VIEW_PATH}/:id`, (_req: Request, res: Response) => {
    res.set({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      // The widget runs in the host's sandboxed iframe on another origin.
      'Cross-Origin-Resource-Policy': 'cross-origin'
    })
    if (!config.streetView.enabled) {
      res.status(404).type('text/plain').send('Not found')
      return
    }
    res.status(501).type('text/plain').send('Street View images are not available on this server yet.')
  })
}
