import { readFileSync } from 'node:fs'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'

// The widget is one HTML file served as an MCP resource. Hosts cache it by URI, so bump the
// version in WIDGET_URI on every change to widget/widget.html.
export const WIDGET_URI = 'ui://widget/homes-v1.html'
export const WIDGET_MIME = 'text/html;profile=mcp-app'

// src/widget.ts and dist/widget.js both sit one level below the repo root.
const WIDGET_FILE = new URL('../widget/widget.html', import.meta.url)

let cachedHtml: string | undefined

export function widgetHtml(): string {
  cachedHtml ??= readFileSync(WIDGET_FILE, 'utf8')
  return cachedHtml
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

export function registerWidget(server: McpServer): void {
  server.registerResource(
    'homes-widget',
    WIDGET_URI,
    { title: 'Home search results', mimeType: WIDGET_MIME },
    async () => ({
      contents: [
        {
          uri: WIDGET_URI,
          mimeType: WIDGET_MIME,
          text: widgetHtml(),
          _meta: {
            'ui': { prefersBorder: true },
            'openai/widgetDescription': 'Shows home search results.'
          }
        }
      ]
    })
  )
}
