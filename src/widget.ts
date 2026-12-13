import { readFileSync } from 'node:fs'
import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'

// The widget is one self-contained HTML file served as an MCP resource. Its sources are in
// widget/src/; `pnpm widget:build` (scripts/build-widget.ts) inlines them into widget/widget.html
// and, whenever the output changes, bumps the version in widget/version.json. Hosts cache the
// widget by URI, so the version is part of WIDGET_URI and every change gets a new URI.

// src/widget.ts and dist/widget.js both sit one level below the repo root.
const WIDGET_FILE = new URL('../widget/widget.html', import.meta.url)
const VERSION_FILE = new URL('../widget/version.json', import.meta.url)

export interface WidgetVersion {
  /** Bumped by the build script on every change to the built HTML. */
  version: number
  /** sha256 of widget/widget.html, so a test can tell when the HTML changed without a bump. */
  sha256: string
}

export function readWidgetVersion(): WidgetVersion {
  const raw = JSON.parse(readFileSync(VERSION_FILE, 'utf8')) as Partial<WidgetVersion>
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1 || typeof raw.sha256 !== 'string') {
    throw new Error('widget/version.json is malformed; run pnpm widget:build')
  }
  return { version: raw.version, sha256: raw.sha256 }
}

export const WIDGET_VERSION = readWidgetVersion().version
export const WIDGET_URI = `ui://widget/homes-v${WIDGET_VERSION}.html`
export const WIDGET_MIME = 'text/html;profile=mcp-app'

/**
 * The widget version an older widget address names, when the server answers for it: 1 up to the
 * current version, written without leading zeros (`ui://widget/homes-v4.html` gives 4). Null for
 * any other URI, including versions newer than this server's.
 */
export function aliasedWidgetVersion(uri: string, current: number = WIDGET_VERSION): number | null {
  const match = /^ui:\/\/widget\/homes-v([1-9]\d{0,8})\.html$/.exec(uri)
  if (!match) return null
  const version = Number(match[1])
  return version <= current ? version : null
}

let cachedHtml: string | undefined

export function widgetHtml(): string {
  cachedHtml ??= readFileSync(WIDGET_FILE, 'utf8')
  return cachedHtml
}

/** Origins the widget may load from, in the MCP Apps shape (`_meta.ui.csp`). */
export interface WidgetCsp {
  /** Origins for fetch/XHR/WebSocket. The widget makes none: tool calls go through the host. */
  connectDomains: string[]
  /** Origins for images, scripts, styles and fonts. */
  resourceDomains: string[]
}

export interface WidgetCspOptions {
  /** This server's origin while home photos or Street View images are on, else null. */
  imageOrigin: string | null
  /** Tile URL template of the widget's map, else null or unset. Its origin becomes an image source. */
  mapTileUrl?: string | null
}

/**
 * The widget's content security policy. By default it loads nothing from the network: the HTML is
 * self-contained and the image slot shows an inline placeholder. Only when home photos or Street
 * View are switched on does this server's own origin (its image routes) become an allowed image source, and only
 * when the map is on does the tile server's origin.
 */
export function widgetCsp(options: WidgetCspOptions = { imageOrigin: null }): WidgetCsp {
  const resourceDomains: string[] = []
  if (options.imageOrigin) resourceDomains.push(new URL(options.imageOrigin).origin)
  if (options.mapTileUrl) {
    const origin = new URL(options.mapTileUrl.replace('{z}', '1').replace('{x}', '1').replace('{y}', '1')).origin
    if (!resourceDomains.includes(origin)) resourceDomains.push(origin)
  }
  return { connectDomains: [], resourceDomains }
}

// _meta for a tool whose result the widget renders: the MCP Apps link (ui.resourceUri) and
// ChatGPT's alias for it (openai/outputTemplate).
export function widgetToolMeta(invoking: string, invoked: string): Record<string, unknown> {
  return {
    'ui': { resourceUri: WIDGET_URI },
    'openai/outputTemplate': WIDGET_URI,
    'openai/toolInvocation/invoking': invoking,
    'openai/toolInvocation/invoked': invoked
  }
}

/** The widget resource's `_meta`: CSP in the MCP Apps shape and in ChatGPT's. */
export function widgetResourceMeta(csp: WidgetCsp): Record<string, unknown> {
  return {
    'ui': { prefersBorder: true, csp: { connectDomains: [...csp.connectDomains], resourceDomains: [...csp.resourceDomains] } },
    'openai/widgetPrefersBorder': true,
    'openai/widgetCSP': { connect_domains: [...csp.connectDomains], resource_domains: [...csp.resourceDomains] },
    'openai/widgetDescription': 'Shows home search results on a map and as cards, with the criteria applied, scored and not verified, and how many homes each criterion left.'
  }
}

export function registerWidget(server: McpServer, csp: WidgetCsp = widgetCsp()): void {
  const meta = widgetResourceMeta(csp)
  const contents = (uri: string) => ({ contents: [{ uri, mimeType: WIDGET_MIME, text: widgetHtml(), _meta: meta }] })
  server.registerResource(
    'homes-widget',
    WIDGET_URI,
    { title: 'Home search results', mimeType: WIDGET_MIME, _meta: meta },
    async () => contents(WIDGET_URI)
  )
  // Hosts snapshot the tool list, widget address included, until the user refreshes it, so they
  // keep asking for the address that was current then. Every older address answers with the
  // current widget. It is a template without a list callback, so resources/list still names only
  // WIDGET_URI. Anything else (a newer version, another name) fails as an unknown resource did.
  server.registerResource(
    'homes-widget-earlier-versions',
    new ResourceTemplate('ui://widget/homes-v{version}.html', { list: undefined }),
    { title: 'Home search results (earlier widget addresses)', mimeType: WIDGET_MIME, _meta: meta },
    async (uri) => {
      if (aliasedWidgetVersion(uri.toString()) === null) {
        throw new McpError(ErrorCode.InvalidParams, `Resource ${uri.toString()} not found`)
      }
      return contents(uri.toString())
    }
  )
}
