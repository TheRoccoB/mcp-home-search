// MCP tool registration: every tool the server exposes is registered from here.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { Config } from '../config.js'
import { registerPingTool } from './ping.js'

export function registerTools(server: McpServer, _config: Config): void {
  registerPingTool(server)
}
