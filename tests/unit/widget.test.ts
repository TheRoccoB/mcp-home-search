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
import { WIDGET_URI, WIDGET_VERSION, readWidgetVersion, widgetCsp, widgetHtml } from '../../src/widget.js'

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
