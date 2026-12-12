// Home images served by this server, so no API key ever reaches the browser and the widget loads
// images from one origin only.
//
// /img/home/:id serves a photo already stored by a search (HOME_PHOTOS_ENABLED, see src/photos/).
// It only reads: it never starts a lookup, never contacts another server and never spends anything.
// Anything not stored, or the feature off, is a 404 and the widget shows its placeholder.
//
// Street View is OFF by default (STREET_VIEW_ENABLED=false). While it is off the route answers 404
// and the widget shows a placeholder. The Google call is deliberately not built yet: with the flag
// on, the route answers 501 until the maintainer has created the key and its quota and the fetch,
// counter and cap are added here. The widget falls back to the placeholder on any image error.
import type { Express, Request, Response } from 'express'
import type { Config } from './config.js'
import type { PhotoService } from './photos/index.js'

/** Path prefix of the Street View route; the home id follows it. */
export const STREET_VIEW_PATH = '/img/streetview'
/** Path prefix of the stored home photo route; the home id follows it. */
export const HOME_PHOTO_PATH = '/img/home'

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  // The widget runs in the host's sandboxed iframe on another origin.
  'Cross-Origin-Resource-Policy': 'cross-origin'
}

export function registerImageRoutes(app: Express, config: Pick<Config, 'streetView'>, photos?: Pick<PhotoService, 'photo'>): void {
  app.get(`${HOME_PHOTO_PATH}/:id`, (req: Request, res: Response) => {
    const id = String(req.params.id ?? '')
    const photo = photos && id.length > 0 && id.length <= 300 ? photos.photo(id) : null
    if (!photo) {
      res.set({ ...BASE_HEADERS, 'Cache-Control': 'no-store' })
      res.status(404).type('text/plain').send('Not found')
      return
    }
    res.set({ ...BASE_HEADERS, 'Content-Type': photo.contentType, 'Cache-Control': 'public, max-age=86400' })
    res.status(200).end(Buffer.from(photo.bytes))
  })

  app.get(`${STREET_VIEW_PATH}/:id`, (_req: Request, res: Response) => {
    res.set({ ...BASE_HEADERS, 'Cache-Control': 'no-store' })
    if (!config.streetView.enabled) {
      res.status(404).type('text/plain').send('Not found')
      return
    }
    res.status(501).type('text/plain').send('Street View images are not available on this server yet.')
  })
}
