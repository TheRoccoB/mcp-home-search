// MCP tool registration: every tool the server exposes is registered from here. All three tools
// are read-only and keep nothing between calls; the shared services hold only caches and the
// spend ledger.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { SearchHomesInputSchema } from '../core/index.js'
import {
  EstimatePaymentInputSchema,
  EstimatePaymentOutputSchema,
  GetHomeDetailsInputSchema,
  GetHomeDetailsOutputSchema,
  SearchHomesToolOutputSchema,
  WIDGET_META_KEY,
  estimatePayment,
  getHomeDetails,
  searchHomes,
  type AppServices
} from '../search/index.js'
import { WIDGET_VERSION, widgetToolMeta } from '../widget.js'
import { ESTIMATE_PAYMENT_DESCRIPTION, GET_HOME_DETAILS_DESCRIPTION, SEARCH_HOMES_DESCRIPTION } from './descriptions.js'

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true } as const

// The widget may call these tools itself (details view, "search this area").
const WIDGET_CALLABLE = { 'openai/widgetAccessible': true }

/** What the server knows about its own build. */
export interface ToolBuildInfo {
  /** Short hash of the commit the server was built from; unset when unknown (dev, tests). */
  commit?: string | undefined
}

/**
 * The tool result's widget-only `_meta`: the view's data plus the widget version this server
 * serves now and the server's commit. A widget built as an older version (a host that has not
 * refreshed its copy of the tool list) compares the versions and tells the user a newer view is
 * available; it shows both, small, under "How this search was performed". Never in `content`.
 */
function widgetMeta(data: object, build: ToolBuildInfo): Record<string, unknown> {
  return { [WIDGET_META_KEY]: { ...data, widget_version: WIDGET_VERSION, server_commit: build.commit ?? null } }
}

/** Text content mirrors the structured result, for clients that read only `content`. */
function result(structured: object, meta?: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(structured) }],
    structuredContent: structured as Record<string, unknown>,
    ...(meta ? { _meta: meta } : {})
  }
}

/**
 * `toolMeta` is added to every tool's `_meta`: with login on and discovery open, the
 * `securitySchemes` that tell the host each tool needs OAuth.
 */
export function registerTools(server: McpServer, services: AppServices, toolMeta: Record<string, unknown> = {}, build: ToolBuildInfo = {}): void {
  server.registerTool(
    'search_homes',
    {
      title: 'Search homes',
      description: SEARCH_HOMES_DESCRIPTION,
      inputSchema: SearchHomesInputSchema,
      outputSchema: SearchHomesToolOutputSchema,
      annotations: { ...READ_ONLY, openWorldHint: true },
      _meta: { ...widgetToolMeta('Searching homes…', 'Homes found'), ...WIDGET_CALLABLE, ...toolMeta }
    },
    async (args, extra) => {
      const out = await searchHomes(services, args, { signal: extra.signal })
      return result(out.structuredContent, widgetMeta(out.meta, build))
    }
  )

  server.registerTool(
    'get_home_details',
    {
      title: 'Home details',
      description: GET_HOME_DETAILS_DESCRIPTION,
      inputSchema: GetHomeDetailsInputSchema,
      outputSchema: GetHomeDetailsOutputSchema,
      annotations: { ...READ_ONLY, openWorldHint: true },
      _meta: { ...widgetToolMeta('Loading home details…', 'Home details loaded'), ...WIDGET_CALLABLE, ...toolMeta }
    },
    async (args, extra) => {
      const out = await getHomeDetails(services, args, { signal: extra.signal })
      return result(out.structuredContent, widgetMeta(out.meta, build))
    }
  )

  server.registerTool(
    'estimate_payment',
    {
      title: 'Estimate monthly payment',
      description: ESTIMATE_PAYMENT_DESCRIPTION,
      inputSchema: EstimatePaymentInputSchema,
      outputSchema: EstimatePaymentOutputSchema,
      annotations: { ...READ_ONLY, openWorldHint: false },
      _meta: { ...WIDGET_CALLABLE, ...toolMeta }
    },
    async args => result(estimatePayment(args))
  )
}
