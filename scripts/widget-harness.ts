// Dev-only harness: shows the widget without ChatGPT or Claude. It serves widget/dev/harness.html,
// a page that plays the host's side of the MCP Apps bridge, and runs the real tools through an
// in-process MCP client against the synthetic fixtures (DATA_MODE=fixtures: no key, no network).
// The widget frame gets the same content security policy a host would build from the widget
// resource's _meta.ui.csp, so a CSP mistake shows up here.
//
//   pnpm widget:harness             then open http://127.0.0.1:5179/
//   PORT=5200 pnpm widget:harness
//
// Never deploy this: it is not part of the server build (src/ only).
import { readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { fileURLToPath } from 'node:url'
import express, { type Request, type Response } from 'express'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { buildMcpServer } from '../src/server.js'
import { OSM_SOURCE } from '../src/enrich/index.js'
import type { ListingSource } from '../src/rentcast/index.js'
import { WIDGET_META_KEY, fixtureServices, type AppServices, type EnrichmentProvider } from '../src/search/index.js'
import { HOME_PHOTO_PATH, STREET_VIEW_PATH } from '../src/images.js'
import type { PhotoService } from '../src/photos/index.js'
import { WIDGET_URI, WIDGET_VERSION, type WidgetCsp } from '../src/widget.js'
import { buildWidgetHtml } from './build-widget.js'

const HARNESS_PAGE = new URL('../widget/dev/harness.html', import.meta.url)

export interface Scenario {
  title: string
  tool: 'search_homes' | 'get_home_details'
  args: Record<string, unknown>
  /** Harness options this scenario always uses (they win over the page's query). */
  options?: Partial<HarnessOptions>
}

const twoCities = {
  locations: [{ city: 'Seattle', state: 'WA' }, { city: 'Austin', state: 'TX' }],
  listing_type: 'sale',
  bedrooms: { min: 3 },
  mentioned_protected_characteristics: [],
  limit: 8
}

const seattleFive = {
  locations: [{ city: 'Seattle', state: 'WA' }],
  listing_type: 'sale',
  price: { max: 1200000 },
  bedrooms: { min: 3 },
  year_built: { min: 2000 },
  near: [{ kind: 'park', max_miles: 0.5 }],
  quiet_street: true,
  other_criteria: ['pool'],
  mentioned_protected_characteristics: []
}

/** Fixture searches the harness can show. `details` asks for the first Seattle home. */
export const SCENARIOS: Record<string, Scenario> = {
  'seattle': { title: 'Seattle, five criteria (for sale)', tool: 'search_homes', args: seattleFive },
  'austin': {
    title: 'Austin, nice-to-haves and a stretch price',
    tool: 'search_homes',
    args: {
      locations: [{ city: 'Austin', state: 'TX' }],
      listing_type: 'sale',
      bedrooms: { min: 3 },
      price: { max: 400000 },
      price_stretch_max: 500000,
      nice_to_have: { year_built: { min: 2010 }, near: [{ kind: 'grocery', max_miles: 0.5 }], quiet_street: true, other_criteria: ['pool'] },
      other_criteria: ['walk-in shower', 'trailer parking'],
      mentioned_protected_characteristics: [],
      limit: 12
    }
  },
  'denver-rent': {
    title: 'Denver rentals near transit',
    tool: 'search_homes',
    args: {
      locations: [{ city: 'Denver', state: 'CO' }],
      listing_type: 'rent',
      bedrooms: { min: 2, max: 2 },
      price: { max: 2500 },
      near: [{ kind: 'transit_stop', max_miles: 0.5 }],
      mentioned_protected_characteristics: []
    }
  },
  'mercer': {
    title: 'Three Mercer County towns',
    tool: 'search_homes',
    args: {
      locations: [
        { city: 'Hamilton', state: 'NJ', county: 'Mercer' },
        { city: 'Lawrence', state: 'NJ', county: 'Mercer' },
        { city: 'Ewing', state: 'NJ' }
      ],
      listing_type: 'sale',
      bedrooms: { min: 2, max: 3 },
      mentioned_protected_characteristics: [],
      limit: 6
    }
  },
  'towns-tagged': {
    title: 'Two towns, some homes listed in nearby cities',
    tool: 'search_homes',
    args: {
      locations: [{ city: 'Lawrence', state: 'NJ', county: 'Mercer' }, { city: 'Ewing', state: 'NJ' }],
      listing_type: 'sale',
      mentioned_protected_characteristics: [],
      sort: 'price_asc',
      limit: 8
    }
  },
  'empty': {
    title: 'Nothing matches (Marfa under $10k)',
    tool: 'search_homes',
    args: { locations: [{ city: 'Marfa', state: 'TX' }], listing_type: 'sale', price: { max: 10000 }, mentioned_protected_characteristics: [] }
  },
  'clarify': {
    title: 'Ambiguous town (Hamilton, NJ)',
    tool: 'search_homes',
    args: { locations: [{ city: 'Hamilton', state: 'NJ' }, { city: 'Ewing', state: 'NJ' }], listing_type: 'sale', mentioned_protected_characteristics: [] }
  },
  'refused': {
    title: 'Refused (fair housing)',
    tool: 'search_homes',
    args: { locations: [{ city: 'Marfa', state: 'TX' }], listing_type: 'sale', mentioned_protected_characteristics: ['religion of the neighbors'] }
  },
  'details': { title: 'Details called by the model', tool: 'get_home_details', args: { id: '$first-seattle' } },
  'source-down': {
    title: 'Listings service down',
    tool: 'search_homes',
    args: seattleFive,
    options: { listings: 'fail' }
  },
  'source-partial': {
    title: 'Listings service down for one city',
    tool: 'search_homes',
    args: twoCities,
    options: { listings: 'partial' }
  },
  'cap-nothing-saved': {
    title: 'Listing allowance used up, nothing saved',
    tool: 'search_homes',
    args: seattleFive,
    options: { listings: 'cap' }
  }
}

export interface HarnessOptions {
  /** on: tiles drawn by this harness; broken: tile URLs that fail; off: no map. */
  map: 'on' | 'off' | 'broken'
  /**
   * off: placeholder; on: harness demo Street View images; broken: image URLs that fail; photo:
   * every home has a stored web-search photo, served here as a tall portrait image so the check can
   * see that an odd aspect ratio does not change the card. pending: every home's photo lookup is
   * still running when the result is sent; the photo route answers 404 to the first two requests
   * for a home and the photo after. pending-none: the same, but the route never has the photo.
   */
  images: 'off' | 'on' | 'broken' | 'photo' | 'pending' | 'pending-none'
  /** Give every home an example.com "see photos" link (synthetic homes have none). */
  photos: boolean
  /**
   * Label the made-up map measurements as OpenStreetMap data, as live mode does, so the credit the
   * widget must show can be seen here. Dev only: fixtures data is never credited to OpenStreetMap.
   */
  osm: boolean
  /** Make every listings response a full page (500), as a busy area would, to show the capped notice. */
  capped: boolean
  /**
   * The widget version results name. same: what this server sends (the widget's own version);
   * newer: one higher, as when a host runs an old copy of the widget, to show the update notice;
   * older: one lower, as when the widget is newer than the server; none: no version, as servers
   * before it was added sent.
   */
  serverVersion: 'same' | 'newer' | 'older' | 'none'
  /** The server commit results name (a short hex hash), or null for none, as in dev and tests. */
  commit: string | null
  /**
   * ok: the fixtures answer; fail: every listings request fails, as when RentCast times out;
   * partial: the first request of each search answers and the rest fail; cap: every request is
   * refused at the monthly cap with nothing saved.
   */
  listings: 'ok' | 'fail' | 'partial' | 'cap'
}

function parseOptions(q: Record<string, unknown>): HarnessOptions {
  const images = q.images === 'on' || q.images === 'broken' || q.images === 'photo' || q.images === 'pending' || q.images === 'pending-none' ? q.images : 'off'
  const on = (v: unknown) => v === '1' || v === 'true' || v === true
  const serverVersion = q.server_version === 'newer' || q.server_version === 'older' || q.server_version === 'none' ? q.server_version : 'same'
  const commit = typeof q.commit === 'string' && /^[0-9a-f]{7,40}$/i.test(q.commit) ? q.commit : null
  const listings = q.listings === 'fail' || q.listings === 'partial' || q.listings === 'cap' ? q.listings : 'ok'
  return { images, photos: on(q.photos), osm: on(q.osm), capped: on(q.capped), map: q.map === 'off' || q.map === 'broken' ? q.map : 'on', serverVersion, commit, listings }
}

/** A listings answer for a request that failed, as RentCastClient gives on a timeout. */
function failedSearch(query: Parameters<ListingSource['search']>[0]): Awaited<ReturnType<ListingSource['search']>> {
  return {
    query: query as never,
    queryKey: 'harness-failed',
    listings: [],
    source: 'none',
    dataAsOf: null,
    fullPage: false,
    totalCount: null,
    refused: null,
    error: 'RentCast request timed out (harness)',
    budget: null
  }
}

/** A listings answer refused at the monthly cap with nothing saved, as RentCastClient gives. */
function cappedSearch(query: Parameters<ListingSource['search']>[0]): Awaited<ReturnType<ListingSource['search']>> {
  return { ...failedSearch(query), queryKey: 'harness-capped', error: null, refused: { reason: 'monthly-cap', message: 'monthly cap reached (harness)' } }
}

const HANDSHAKE_LINE = 'const HANDSHAKE = { slowMs: 3000, noHostMs: 20000 }'
const PHOTO_RETRY_LINE = 'const PHOTO_RETRY_MS = [2000, 3000, 5000, 8000, 10000, 15000, 20000, 30000]'

function timingParam(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : NaN
  return Number.isInteger(n) && n >= 0 && n <= 120000 ? n : null
}

/**
 * The built widget, with its handshake waits shortened when the query asks (slow_ms, nohost_ms),
 * so widget:check can test a late ui/initialize reply without waiting 20 seconds, and with the
 * pending-photo retry waits set to retry_ms each, so it can test them without waiting 90 seconds.
 */
export function harnessWidgetHtml(q: Record<string, unknown>): string {
  let html = buildWidgetHtml(WIDGET_VERSION)
  const slow = timingParam(q.slow_ms)
  const noHost = timingParam(q.nohost_ms)
  const retry = timingParam(q.retry_ms)
  if (slow !== null || noHost !== null) {
    if (!html.includes(HANDSHAKE_LINE)) throw new Error(`widget.js no longer contains "${HANDSHAKE_LINE}"; update the harness`)
    html = html.replace(HANDSHAKE_LINE, () => `const HANDSHAKE = { slowMs: ${slow ?? 3000}, noHostMs: ${noHost ?? 20000} }`)
  }
  if (retry !== null) {
    if (!html.includes(PHOTO_RETRY_LINE)) throw new Error(`widget.js no longer contains "${PHOTO_RETRY_LINE}"; update the harness`)
    html = html.replace(PHOTO_RETRY_LINE, () => `const PHOTO_RETRY_MS = [${new Array<number>(8).fill(retry).join(', ')}]`)
  }
  return html
}

/** Builds the CSP header a host would derive from the widget resource's _meta.ui.csp. */
export function cspHeader(csp: WidgetCsp): string {
  const res = csp.resourceDomains.join(' ')
  const connect = csp.connectDomains.length > 0 ? csp.connectDomains.join(' ') : '\'none\''
  return [
    'default-src \'none\'',
    `script-src 'unsafe-inline' ${res}`.trim(),
    `style-src 'unsafe-inline' ${res}`.trim(),
    `img-src data: blob: ${res}`.trim(),
    `font-src data: ${res}`.trim(),
    `connect-src ${connect}`,
    'base-uri \'none\'',
    'form-action \'none\''
  ].join('; ')
}

const DEMO_IMAGE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180">
<rect width="320" height="110" fill="#9cc7ef"/><rect y="110" width="320" height="70" fill="#7c8a7a"/>
<rect x="0" y="140" width="320" height="40" fill="#5b5f66"/><rect x="40" y="158" width="40" height="4" fill="#eee"/>
<rect x="140" y="158" width="40" height="4" fill="#eee"/><rect x="240" y="158" width="40" height="4" fill="#eee"/>
<polygon points="110,70 170,30 230,70" fill="#8a4b3c"/><rect x="120" y="70" width="100" height="62" fill="#e9dcc3"/>
<rect x="160" y="100" width="20" height="32" fill="#6b4a2f"/><rect x="132" y="82" width="18" height="16" fill="#cfe3f5"/>
<rect x="190" y="82" width="18" height="16" fill="#cfe3f5"/><text x="8" y="20" font-family="sans-serif" font-size="12" fill="#123">Harness demo image</text>
</svg>`

const PORTRAIT_IMAGE = `<svg xmlns="http://www.w3.org/2000/svg" width="150" height="500" viewBox="0 0 150 500">
<rect width="150" height="500" fill="#d9c7a7"/><rect x="25" y="120" width="100" height="260" fill="#8a4b3c"/>
<text x="8" y="20" font-family="sans-serif" font-size="12" fill="#123">Portrait demo</text>
</svg>`

export interface Harness {
  url: string
  close(): Promise<void>
}

export async function startHarness(port = 5179, host = '127.0.0.1'): Promise<Harness> {
  const base = fixtureServices()
  let origin = ''

  function services(options: HarnessOptions): AppServices {
    const imageBaseUrl = options.images === 'on' || options.images === 'photo'
      ? origin
      : options.images === 'pending' ? `${origin}/pending` : options.images === 'broken' ? `${origin}/broken` : options.images === 'pending-none' ? `${origin}/no-photos` : null
    const enrichment: EnrichmentProvider = options.osm
      ? {
          synthetic: base.enrichment.synthetic,
          measure: async (listings, request, measureOptions) => ({ ...await base.enrichment.measure(listings, request, measureOptions), source: { ...OSM_SOURCE } })
        }
      : base.enrichment
    let calls = 0
    const listings: ListingSource = {
      search: async (q) => {
        calls++
        if (options.listings === 'cap') return cappedSearch(q)
        if (options.listings === 'fail' || (options.listings === 'partial' && calls > 1)) return failedSearch(q)
        const r = await base.listings.search(q)
        return options.capped ? { ...r, fullPage: true } : r
      }
    }
    // The map's tiles come from this harness (a drawn grid), never from a real tile server.
    const mapTileUrl = options.map === 'off' ? null : `${origin}/${options.map === 'broken' ? 'no-tiles' : 'tiles'}/{z}/{x}/{y}.png`
    // Photo mode: every home "has" a stored photo; pending modes: every home's lookup is still
    // running. No lookup ever runs here.
    const pending = options.images === 'pending' || options.images === 'pending-none'
    const photos: PhotoService | undefined = options.images === 'photo' || pending
      ? { hasPhoto: () => !pending, pending: () => pending, photo: () => null, prepare: async () => undefined }
      : undefined
    return {
      ...base,
      enrichment,
      listings,
      streetViewEnabled: options.images === 'on' || options.images === 'broken',
      imageBaseUrl,
      mapTileUrl,
      ...(photos ? { photos } : {})
    }
  }

  async function withClient<T>(options: HarnessOptions, fn: (client: Client) => Promise<T>): Promise<T> {
    const server = buildMcpServer(services(options), {}, { commit: options.commit ?? undefined })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'widget-harness', version: '0.0.0' })
    await server.connect(serverSide)
    await client.connect(clientSide)
    try {
      return await fn(client)
    } finally {
      await client.close()
      await server.close()
    }
  }

  async function callTool(name: string, args: Record<string, unknown>, options: HarnessOptions): Promise<CallToolResult> {
    if (args.id === '$first-seattle') {
      const first = await callTool('search_homes', seattleFive, options)
      const homes = (first.structuredContent as { homes?: { id: string }[] }).homes ?? []
      args = { ...args, id: homes[0]?.id ?? 'missing' }
    }
    const result = await withClient(options, client => client.callTool({ name, arguments: args })) as CallToolResult
    if (options.photos) addExamplePhotos(result)
    setServerVersion(result, options.serverVersion)
    return result
  }

  const app = express()
  app.disable('x-powered-by')
  app.use(express.json({ limit: '256kb' }))

  app.get('/', (_req: Request, res: Response) => {
    res.type('html').send(readFileSync(HARNESS_PAGE, 'utf8'))
  })

  app.get('/favicon.ico', (_req: Request, res: Response) => {
    res.status(204).end()
  })

  // Stand-in map tiles: a pale square with a grid line and its z/x/y, so panning and zooming show.
  app.get('/tiles/:z/:x/:y.png', (req: Request, res: Response) => {
    const label = [req.params.z, req.params.x, req.params.y].map(v => String(v).replace(/[^0-9]/g, '')).join('/')
    res.set('Cache-Control', 'no-store')
    res.type('image/svg+xml').send(`<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="#e8efe4"/><path d="M0 0H256V256" fill="none" stroke="#b9c7b4"/><text x="8" y="20" font-family="sans-serif" font-size="12" fill="#5d6b58">${label}</text></svg>`)
  })

  app.get('/scenarios', (_req: Request, res: Response) => {
    res.json(Object.fromEntries(Object.entries(SCENARIOS).map(([k, v]) => [k, v.title])))
  })

  // The widget, rebuilt from widget/src on every load, with the CSP its resource declares.
  app.get('/widget.html', async (req: Request, res: Response) => {
    const options = parseOptions(req.query)
    const resource = await withClient(options, client => client.readResource({ uri: WIDGET_URI }))
    const meta = resource.contents[0]?._meta as { ui?: { csp?: WidgetCsp } } | undefined
    const csp = meta?.ui?.csp ?? { connectDomains: [], resourceDomains: [] }
    res.set('Content-Security-Policy', cspHeader(csp))
    res.set('Cache-Control', 'no-store')
    res.type('html').send(harnessWidgetHtml(req.query))
  })

  app.post('/call', async (req: Request, res: Response) => {
    const body = req.body as { name?: unknown, arguments?: unknown, scenario?: unknown, options?: Record<string, unknown> }
    const options = parseOptions(body.options ?? {})
    try {
      if (typeof body.scenario === 'string') {
        const s = SCENARIOS[body.scenario]
        if (!s) {
          res.status(404).json({ error: 'unknown scenario' })
          return
        }
        res.json({ tool: s.tool, arguments: s.args, result: await callTool(s.tool, { ...s.args }, { ...options, ...s.options }) })
        return
      }
      if (typeof body.name !== 'string' || !body.arguments || typeof body.arguments !== 'object') {
        res.status(400).json({ error: 'name and arguments are required' })
        return
      }
      res.json({ result: await callTool(body.name, body.arguments as Record<string, unknown>, options) })
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) })
    }
  })

  // A tall portrait stand-in for a stored photo (3:10), to prove the card's frame does not grow.
  app.get(`${HOME_PHOTO_PATH}/:id`, (_req: Request, res: Response) => {
    res.set('Cross-Origin-Resource-Policy', 'cross-origin')
    res.type('image/svg+xml').send(PORTRAIT_IMAGE)
  })

  // images=pending: a lookup still running. 404 (as the real route answers until the photo is
  // stored) to the first request and the widget's first retry (?try=1), the photo from ?try=2.
  // images=pending-none uses /no-photos, which never has one (the harness's plain 404).
  app.get(`/pending${HOME_PHOTO_PATH}/:id`, (req: Request, res: Response) => {
    res.set({ 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'no-store' })
    if (!(Number(req.query.try ?? 0) >= 2)) {
      res.status(404).type('text/plain').send('Not found')
      return
    }
    res.type('image/svg+xml').send(PORTRAIT_IMAGE)
  })

  app.get(`${STREET_VIEW_PATH}/:id`, (_req: Request, res: Response) => {
    res.set('Cross-Origin-Resource-Policy', 'cross-origin')
    res.type('image/svg+xml').send(DEMO_IMAGE)
  })

  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(port, host, () => resolve(s))
  })
  const address = server.address() as AddressInfo
  origin = `http://${host}:${address.port}`
  return {
    url: origin,
    close: () => new Promise((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
  }
}

function addExamplePhotos(result: CallToolResult): void {
  const meta = result._meta?.[WIDGET_META_KEY] as { view?: string, homes?: { id: string, photos_url: string | null }[], photos_url?: string | null } | undefined
  if (!meta) return
  const link = (id: string) => `https://example.com/photos/${encodeURIComponent(id)}`
  if (meta.view === 'search') for (const h of meta.homes ?? []) h.photos_url = link(h.id)
  if (meta.view === 'details') {
    const id = (result.structuredContent as { home?: { id: string } } | undefined)?.home?.id
    if (id) meta.photos_url = link(id)
  }
}

function setServerVersion(result: CallToolResult, mode: HarnessOptions['serverVersion']): void {
  const meta = result._meta?.[WIDGET_META_KEY] as { widget_version?: number } | undefined
  if (!meta || mode === 'same') return
  if (mode === 'none') delete meta.widget_version
  else meta.widget_version = mode === 'newer' ? WIDGET_VERSION + 1 : WIDGET_VERSION - 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const harness = await startHarness(Number(process.env.PORT ?? 5179))
  console.log(`Widget harness on ${harness.url}/  (fixtures only, no network)`)
}
