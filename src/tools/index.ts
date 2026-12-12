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
import { widgetToolMeta } from '../widget.js'
import { ESTIMATE_PAYMENT_DESCRIPTION, GET_HOME_DETAILS_DESCRIPTION, SEARCH_HOMES_DESCRIPTION } from './descriptions.js'

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true } as const

// The widget may call these tools itself (details view, "search this area").
const WIDGET_CALLABLE = { 'openai/widgetAccessible': true }

/** Text content mirrors the structured result, for clients that read only `content`. */
function result(structured: object, meta?: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(structured) }],
    structuredContent: structured as Record<string, unknown>,
    ...(meta ? { _meta: meta } : {})
  }
}

export function registerTools(server: McpServer, services: AppServices): void {
  server.registerTool(
    'search_homes',
    {
      title: 'Search homes',
      description: SEARCH_HOMES_DESCRIPTION,
      inputSchema: SearchHomesInputSchema,
      outputSchema: SearchHomesToolOutputSchema,
      annotations: { ...READ_ONLY, openWorldHint: true },
      _meta: { ...widgetToolMeta('Searching homes…', 'Homes found'), ...WIDGET_CALLABLE }
    },
    async (args, extra) => {
      const out = await searchHomes(services, args, { signal: extra.signal })
      return result(out.structuredContent, { [WIDGET_META_KEY]: out.meta })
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
      _meta: { ...widgetToolMeta('Loading home details…', 'Home details loaded'), ...WIDGET_CALLABLE }
    },
    async (args, extra) => {
      const out = await getHomeDetails(services, args, { signal: extra.signal })
      return result(out.structuredContent, { [WIDGET_META_KEY]: out.meta })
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
      _meta: WIDGET_CALLABLE
    },
    async args => result(estimatePayment(args))
  )
}
