import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { widgetToolMeta } from '../widget.js'
import { SERVER_NAME, SERVER_VERSION } from '../version.js'

// Placeholder tool so the server has something to list and call. Remove it when the real tools land.
export function registerPingTool(server: McpServer): void {
  server.registerTool(
    'ping',
    {
      title: 'Ping',
      description: 'Checks that the home search server is reachable. Returns the server name, version and time.',
      inputSchema: {},
      outputSchema: {
        ok: z.boolean(),
        server: z.string(),
        version: z.string(),
        serverTime: z.string()
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
        idempotentHint: true
      },
      _meta: widgetToolMeta('Checking the server…', 'Server checked')
    },
    async () => {
      const structuredContent = {
        ok: true,
        server: SERVER_NAME,
        version: SERVER_VERSION,
        serverTime: new Date().toISOString()
      }
      return {
        content: [{ type: 'text', text: `${SERVER_NAME} ${SERVER_VERSION} is up (${structuredContent.serverTime}).` }],
        structuredContent
      }
    }
  )
}
