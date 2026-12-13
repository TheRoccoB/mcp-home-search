// The widget resource: built from its sources, versioned in its URI, with a CSP that allows
// nothing from the network unless Street View is switched on; and the Street View image route,
// which is a stub that answers 404 while the flag is off.
import { readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, describe, expect, it } from 'vitest'
import { checkWidgetBuild, sha256 } from '../../scripts/build-widget.js'
import { loadConfig, type Config } from '../../src/config.js'
import { HOME_PHOTO_PATH, STREET_VIEW_PATH } from '../../src/images.js'
import { WIDGET_META_KEY, fixtureServices, homeImage, imageBaseUrlFor, type AppServices, type SearchWidgetMeta } from '../../src/search/index.js'
import { buildMcpServer, createApp } from '../../src/server.js'
import { WIDGET_MIME, WIDGET_URI, WIDGET_VERSION, aliasedWidgetVersion, readWidgetVersion, widgetCsp, widgetHtml } from '../../src/widget.js'

async function withClient<T>(services: AppServices, fn: (c: Client) => Promise<T>): Promise<T> {
  const server = buildMcpServer(services)
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'widget-test', version: '0' })
  await server.connect(b)
  await client.connect(a)
  try {
    return await fn(client)
  } finally {
    await client.close()
    await server.close()
  }
}

describe('widget build and version', () => {
  it('widget/widget.html is the current build of widget/src and version.json matches it', () => {
    expect(checkWidgetBuild()).toEqual([])
  })

  it('puts the version in the URI, so every HTML change gets a new URI', () => {
    const v = readWidgetVersion()
    expect(v.sha256).toBe(sha256(widgetHtml()))
    expect(WIDGET_VERSION).toBe(v.version)
    expect(WIDGET_URI).toBe(`ui://widget/homes-v${v.version}.html`)
    // homes-v1 was the placeholder JSON view shipped before this widget.
    expect(v.version).toBeGreaterThan(1)
  })

  it('is self-contained and never builds HTML from strings', () => {
    const html = widgetHtml()
    expect(html).not.toMatch(/<script[^>]+src=/i)
    expect(html).not.toMatch(/<link[^>]+href=/i)
    expect(html).not.toMatch(/\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/)
    expect(html).not.toMatch(/\beval\(|new Function\(/)
    // No fetch of its own: data comes from the host and tool calls go through it.
    expect(html).not.toMatch(/\bfetch\(|XMLHttpRequest|WebSocket/)
    expect(readFileSync(new URL('../../widget/src/widget.js', import.meta.url), 'utf8')).toContain('get_home_details')
  })

  it('stamps its own version into the built widget, so it can tell when the server has a newer one', () => {
    const html = widgetHtml()
    expect(html).toContain(`const BUILT_VERSION = parseInt('${WIDGET_VERSION}', 10)`)
    expect(html).not.toContain('__WIDGET_VERSION__')
  })
})

const SEATTLE = { locations: [{ city: 'Seattle', state: 'WA' }], listing_type: 'sale', mentioned_protected_characteristics: [], limit: 2 }

describe('earlier widget addresses', () => {
  // Hosts keep the widget address from their last tool-list refresh and keep reading it.
  it('serves the current widget, with the same _meta, at every address from homes-v1 to the current one', async () => {
    const services = { ...fixtureServices(), mapTileUrl: 'https://tile.example.com/{z}/{x}/{y}.png' }
    await withClient(services, async (c) => {
      const current = (await c.readResource({ uri: WIDGET_URI })).contents[0]
      for (let v = 1; v <= WIDGET_VERSION; v++) {
        const uri = `ui://widget/homes-v${v}.html`
        const read = await c.readResource({ uri })
        expect(read.contents).toHaveLength(1)
        const content = read.contents[0]
        expect(content?.uri).toBe(uri)
        expect(content?.mimeType).toBe(WIDGET_MIME)
        expect(content && 'text' in content ? content.text : '').toBe(widgetHtml())
        expect(content?._meta).toEqual(current?._meta)
      }
    })
  })

  it('refuses newer versions and other names as unknown resources', async () => {
    const refused = [
      `ui://widget/homes-v${WIDGET_VERSION + 1}.html`,
      'ui://widget/homes-v99999.html',
      'ui://widget/homes-v0.html',
      'ui://widget/homes-v04.html',
      'ui://widget/homes-v-1.html',
      'ui://widget/homes-v4.5.html',
      'ui://widget/homes-vx.html',
      'ui://widget/homes-v4.htm',
      'ui://widget/homes-v4.html.bak',
      'ui://widget/other-v4.html',
      'ui://other/homes-v4.html'
    ]
    await withClient(fixtureServices(), async (c) => {
      for (const uri of refused) {
        await expect(c.readResource({ uri }), uri).rejects.toMatchObject({ code: -32602 })
      }
    })
    expect(aliasedWidgetVersion('ui://widget/homes-v3.html', 6)).toBe(3)
    expect(aliasedWidgetVersion('ui://widget/homes-v7.html', 6)).toBeNull()
  })

  it('still lists and links only the current address', async () => {
    await withClient(fixtureServices(), async (c) => {
      expect((await c.listResources()).resources.map(r => r.uri)).toEqual([WIDGET_URI])
      const { tools } = await c.listTools()
      for (const tool of tools.filter(t => t.name !== 'estimate_payment')) {
        expect(tool._meta).toMatchObject({ 'ui': { resourceUri: WIDGET_URI }, 'openai/outputTemplate': WIDGET_URI })
      }
    })
  })
})

describe('widget version in tool results', () => {
  it('search_homes and get_home_details name the widget version the server serves now', async () => {
    await withClient(fixtureServices(), async (c) => {
      const search = await c.callTool({ name: 'search_homes', arguments: SEATTLE })
      const searchMeta = search._meta?.[WIDGET_META_KEY] as SearchWidgetMeta & { widget_version: number }
      expect(searchMeta.view).toBe('search')
      expect(searchMeta.widget_version).toBe(WIDGET_VERSION)
      const id = (search.structuredContent as { homes: { id: string }[] }).homes[0]?.id
      const details = await c.callTool({ name: 'get_home_details', arguments: { id } })
      expect(details._meta?.[WIDGET_META_KEY]).toMatchObject({ view: 'details', widget_version: WIDGET_VERSION })
    })
  })

  it('names it on refused searches too, which the widget also shows', async () => {
    const refused = await withClient(fixtureServices(), c => c.callTool({
      name: 'search_homes',
      arguments: { locations: [{ city: 'Marfa', state: 'TX' }], listing_type: 'sale', mentioned_protected_characteristics: ['religion of the neighbors'] }
    }))
    expect((refused.structuredContent as { status: string }).status).toBe('refused')
    expect(refused._meta?.[WIDGET_META_KEY]).toMatchObject({ widget_version: WIDGET_VERSION })
  })

  it('keeps it in the widget-only _meta, out of what the model reads', async () => {
    await withClient(fixtureServices(), async (c) => {
      const search = await c.callTool({ name: 'search_homes', arguments: SEATTLE })
      const id = (search.structuredContent as { homes: { id: string }[] }).homes[0]?.id
      const details = await c.callTool({ name: 'get_home_details', arguments: { id } })
      const payment = await c.callTool({ name: 'estimate_payment', arguments: { price: 500000, down_payment_percent: 20, interest_rate_percent: 6.5 } })
      for (const r of [search, details, payment]) {
        expect(JSON.stringify(r.content)).not.toContain('widget_version')
        expect(JSON.stringify(r.structuredContent)).not.toContain('widget_version')
        expect(Object.keys(r._meta ?? {}).filter(k => k !== WIDGET_META_KEY)).toEqual([])
      }
      expect(payment._meta?.[WIDGET_META_KEY]).toBeUndefined()
    })
  })
})

describe('server commit in the widget _meta', () => {
  async function withBuild<T>(commit: string | undefined, fn: (c: Client) => Promise<T>): Promise<T> {
    const server = buildMcpServer(fixtureServices(), {}, { commit })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'widget-test', version: '0' })
    await server.connect(b)
    await client.connect(a)
    try {
      return await fn(client)
    } finally {
      await client.close()
      await server.close()
    }
  }

  it('names the commit next to widget_version, for search and details, and null when unknown', async () => {
    await withBuild('c3b5ad7', async (c) => {
      const search = await c.callTool({ name: 'search_homes', arguments: SEATTLE })
      expect(search._meta?.[WIDGET_META_KEY]).toMatchObject({ widget_version: WIDGET_VERSION, server_commit: 'c3b5ad7' })
      const id = (search.structuredContent as { homes: { id: string }[] }).homes[0]?.id
      const details = await c.callTool({ name: 'get_home_details', arguments: { id } })
      expect(details._meta?.[WIDGET_META_KEY]).toMatchObject({ server_commit: 'c3b5ad7' })
      expect(JSON.stringify(search.content)).not.toContain('c3b5ad7')
      expect(JSON.stringify(search.structuredContent)).not.toContain('server_commit')
      expect(JSON.stringify(details.content)).not.toContain('c3b5ad7')
    })
    await withBuild(undefined, async (c) => {
      const search = await c.callTool({ name: 'search_homes', arguments: SEATTLE })
      expect(search._meta?.[WIDGET_META_KEY]).toMatchObject({ server_commit: null })
    })
  })

  it('createApp passes the configured commit (GIT_SHA), shortened, to the tools', async () => {
    const config = loadConfig({ GIT_SHA: 'C3B5AD7E0F12' })
    const app = createApp(config, fixtureServices())
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    try {
      const port = (server.address() as AddressInfo).port
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_homes', arguments: SEATTLE } })
      })
      const body = await res.json() as { result: { _meta: Record<string, { server_commit: string }> } }
      expect(body.result._meta[WIDGET_META_KEY]?.server_commit).toBe('c3b5ad7')
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })
})

describe('widget resource CSP', () => {
  it('allows no network origins while Street View is off', async () => {
    const read = await withClient(fixtureServices(), c => c.readResource({ uri: WIDGET_URI }))
    const meta = read.contents[0]?._meta as Record<string, unknown>
    expect(meta.ui).toEqual({ prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } })
    expect(meta['openai/widgetCSP']).toEqual({ connect_domains: [], resource_domains: [] })
  })

  it('allows this server as an image source only when Street View is on and its URL is known', async () => {
    const services = { ...fixtureServices(), streetViewEnabled: true, imageBaseUrl: 'https://homes.example.com' }
    const read = await withClient(services, c => c.readResource({ uri: WIDGET_URI }))
    const meta = read.contents[0]?._meta as { ui: { csp: { resourceDomains: string[], connectDomains: string[] } } }
    expect(meta.ui.csp).toEqual({ connectDomains: [], resourceDomains: ['https://homes.example.com'] })
    expect(widgetCsp({ imageOrigin: null })).toEqual({ connectDomains: [], resourceDomains: [] })
  })

  it('allows the map tile server as an image source only when the map is on', async () => {
    const services = { ...fixtureServices(), mapTileUrl: 'https://tile.example.com/{z}/{x}/{y}.png' }
    const read = await withClient(services, c => c.readResource({ uri: WIDGET_URI }))
    const meta = read.contents[0]?._meta as Record<string, unknown>
    expect(meta.ui).toEqual({ prefersBorder: true, csp: { connectDomains: [], resourceDomains: ['https://tile.example.com'] } })
    expect(meta['openai/widgetCSP']).toEqual({ connect_domains: [], resource_domains: ['https://tile.example.com'] })
    expect(widgetCsp({ imageOrigin: 'https://tile.example.com', mapTileUrl: 'https://tile.example.com/{z}/{x}/{y}.png' }).resourceDomains).toEqual(['https://tile.example.com'])
    expect(widgetCsp({ imageOrigin: null, mapTileUrl: null })).toEqual({ connectDomains: [], resourceDomains: [] })
  })
})

describe('home images', () => {
  it('only uses the image route when Street View is on and PUBLIC_BASE_URL is set', () => {
    const off = loadConfig({})
    expect(imageBaseUrlFor(off)).toBeNull()
    expect(imageBaseUrlFor(loadConfig({ PUBLIC_BASE_URL: 'https://homes.example.com' }))).toBeNull()
    expect(imageBaseUrlFor(loadConfig({ STREET_VIEW_ENABLED: 'true' }))).toBeNull()
    expect(imageBaseUrlFor(loadConfig({ STREET_VIEW_ENABLED: 'true', PUBLIC_BASE_URL: 'https://homes.example.com/x/' }))).toBe('https://homes.example.com')
    expect(imageBaseUrlFor(loadConfig({
      HOME_PHOTOS_ENABLED: 'true',
      DATA_MODE: 'live',
      SERPER_API_KEY: 'test-key-not-real',
      PUBLIC_BASE_URL: 'https://homes.example.com'
    }))).toBe('https://homes.example.com')
  })

  it('rejects a non-https public URL except for localhost', () => {
    expect(() => loadConfig({ PUBLIC_BASE_URL: 'http://homes.example.com' })).toThrow(/https/)
    expect(() => loadConfig({ PUBLIC_BASE_URL: 'not a url' })).toThrow(/URL/)
    expect(loadConfig({ PUBLIC_BASE_URL: 'http://localhost:3000' }).publicBaseUrl).toBe('http://localhost:3000')
  })

  it('gives a placeholder by default and a route URL when on', () => {
    expect(homeImage({ imageBaseUrl: null }, { id: 'a b' })).toEqual({ url: null, kind: 'placeholder', label: 'No photo available' })
    expect(homeImage({ imageBaseUrl: 'https://homes.example.com' }, { id: 'a b/c' })).toEqual({
      url: `https://homes.example.com${STREET_VIEW_PATH}/a%20b%2Fc`,
      kind: 'street_view',
      label: 'Street view'
    })
  })

  it('prefers a stored photo, and falls back to what happens without one', () => {
    const photos = { hasPhoto: (id: string) => id === 'has photo' }
    const base = 'https://homes.example.com'
    expect(homeImage({ imageBaseUrl: base, streetViewEnabled: false, photos }, { id: 'has photo' })).toEqual({
      url: `${base}${HOME_PHOTO_PATH}/has%20photo`,
      kind: 'photo',
      label: 'Photo from web search'
    })
    expect(homeImage({ imageBaseUrl: base, streetViewEnabled: true, photos }, { id: 'has photo' }).kind).toBe('photo')
    expect(homeImage({ imageBaseUrl: base, streetViewEnabled: false, photos }, { id: 'other' }).kind).toBe('placeholder')
    expect(homeImage({ imageBaseUrl: base, streetViewEnabled: true, photos }, { id: 'other' }).kind).toBe('street_view')
    expect(homeImage({ imageBaseUrl: null, photos }, { id: 'has photo' }).kind).toBe('placeholder')
  })

  it('names the photo route, marked pending, for a home whose lookup is still queued or running', () => {
    const photos = { hasPhoto: (id: string) => id === 'stored', pending: (id: string) => id === 'looking up' }
    const base = 'https://homes.example.com'
    expect(homeImage({ imageBaseUrl: base, streetViewEnabled: false, photos }, { id: 'looking up' })).toEqual({
      url: `${base}${HOME_PHOTO_PATH}/looking%20up`,
      kind: 'photo',
      label: 'Photo from web search',
      pending: true
    })
    // A stored photo is never pending; a home not being looked up falls back as before.
    expect(homeImage({ imageBaseUrl: base, streetViewEnabled: false, photos }, { id: 'stored' }).pending).toBeUndefined()
    expect(homeImage({ imageBaseUrl: base, streetViewEnabled: false, photos }, { id: 'other' }).kind).toBe('placeholder')
    expect(homeImage({ imageBaseUrl: null, photos }, { id: 'looking up' }).kind).toBe('placeholder')
  })

  it('search results carry placeholder images in the widget _meta by default', async () => {
    const result = await withClient(fixtureServices(), c => c.callTool({
      name: 'search_homes',
      arguments: { locations: [{ city: 'Seattle', state: 'WA' }], listing_type: 'sale', mentioned_protected_characteristics: [], limit: 2 }
    }))
    const meta = result._meta?.[WIDGET_META_KEY] as SearchWidgetMeta
    expect(meta.homes.length).toBe(2)
    expect(meta.homes.every(h => h.image.kind === 'placeholder' && h.image.url === null)).toBe(true)
    expect(meta.map).toBeNull()
  })

  it('search results name the map tile server and give each home its coordinates when the map is on', async () => {
    const services = { ...fixtureServices(), mapTileUrl: 'https://tile.example.com/{z}/{x}/{y}.png' }
    const result = await withClient(services, c => c.callTool({
      name: 'search_homes',
      arguments: { locations: [{ city: 'Seattle', state: 'WA' }], listing_type: 'sale', mentioned_protected_characteristics: [], limit: 2 }
    }))
    const meta = result._meta?.[WIDGET_META_KEY] as SearchWidgetMeta
    expect(meta.map).toEqual({
      tile_url: 'https://tile.example.com/{z}/{x}/{y}.png',
      credit: '© OpenStreetMap contributors',
      credit_url: 'https://www.openstreetmap.org/copyright'
    })
    expect(meta.homes.every(h => typeof h.latitude === 'number' && typeof h.longitude === 'number')).toBe(true)
  })
})

// The widget's contact link builders, taken from its source and run on their own.
function widgetContactHelpers(): { mailtoHref: (v: unknown) => string | null, telHref: (v: unknown) => string | null } {
  const src = readFileSync(new URL('../../widget/src/widget.js', import.meta.url), 'utf8')
  const start = src.indexOf('  const EMAIL_RE =')
  const end = src.indexOf('  function placeName(')
  expect(start).toBeGreaterThan(0)
  expect(end).toBeGreaterThan(start)

  return new Function(`${src.slice(start, end)}\nreturn { mailtoHref, telHref }`)() as ReturnType<typeof widgetContactHelpers>
}

describe('widget contact links', () => {
  const { mailtoHref, telHref } = widgetContactHelpers()

  it('makes a mailto: link only from a plain email address', () => {
    expect(mailtoHref('agent.one+homes@example.com')).toBe('mailto:agent.one+homes@example.com')
    expect(mailtoHref('  office@sub.example.com ')).toBe('mailto:office@sub.example.com')
    for (const bad of [
      'agent@example.com?cc=x@example.com',
      'agent@example.com&body=hi',
      'a%40b@example.com',
      'agent@example.com#x',
      'javascript:alert(1)//@example.com',
      'two words@example.com',
      '"q"@example.com',
      'agent@localhost',
      'agent@-example.com',
      'agent@example..com',
      '@example.com',
      'agent@',
      '',
      `${'a'.repeat(65)}@example.com`,
      42,
      null,
      undefined
    ]) expect(mailtoHref(bad)).toBeNull()
  })

  it('makes a tel: link only from a phone number, as +<digits>', () => {
    expect(telHref('2065550102')).toBe('tel:+12065550102')
    expect(telHref('(206) 555-0102')).toBe('tel:+12065550102')
    expect(telHref('206.555.0102')).toBe('tel:+12065550102')
    expect(telHref('1-206-555-0102')).toBe('tel:+12065550102')
    expect(telHref('+44 20 7946 0000')).toBe('tel:+442079460000')
    for (const bad of [
      '555-0102',
      '2065550102 ext 4',
      '206555010299',
      'javascript:alert(1)',
      '206;555;0102',
      '+1 206 555 0102?x',
      '+12',
      '',
      '1'.repeat(40),
      2065550102,
      null
    ]) expect(telHref(bad)).toBeNull()
  })
})

describe('Street View route (stub)', () => {
  let server: Server | undefined
  afterEach(async () => {
    await new Promise(resolve => server ? server.close(resolve) : resolve(undefined))
    server = undefined
  })

  async function status(config: Config): Promise<{ status: number, corp: string | null, cache: string | null }> {
    const app = createApp(config, fixtureServices())
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${STREET_VIEW_PATH}/some-home`)
    await res.text()
    return { status: res.status, corp: res.headers.get('cross-origin-resource-policy'), cache: res.headers.get('cache-control') }
  }

  it('answers 404 while STREET_VIEW_ENABLED is off (the default)', async () => {
    expect(await status(loadConfig({ LOG_MCP_REQUESTS: 'false' }))).toEqual({ status: 404, corp: 'cross-origin', cache: 'no-store' })
  })

  it('answers 501 when switched on, because the Google call is not built yet', async () => {
    const r = await status(loadConfig({ LOG_MCP_REQUESTS: 'false', STREET_VIEW_ENABLED: 'true' }))
    expect(r.status).toBe(501)
  })
})
