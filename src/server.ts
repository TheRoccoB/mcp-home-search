import express, { type Express, type Request, type Response } from 'express'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { clientIp, mountAuthRoutes, requireAccessToken, type AuthRuntime } from './auth/index.js'
import type { Config } from './config.js'
import { hostGuard } from './hostCheck.js'
import { createServices, type AppServices } from './search/index.js'
import { registerTools } from './tools/index.js'
import { SERVER_NAME, SERVER_VERSION } from './version.js'
import { registerWidget } from './widget.js'

// A fresh MCP server per request: the server is stateless, so nothing from one call can leak
// into the next. `services` (listing source, caches, spend ledger) is built once per process.
export function buildMcpServer(services: AppServices): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION })
  registerWidget(server)
  registerTools(server, services)
  return server
}

function logMcpRequest(body: unknown): void {
  const messages: unknown[] = Array.isArray(body) ? body : [body]
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const m = message as { method?: unknown, params?: { name?: unknown, uri?: unknown } }
    const method = typeof m.method === 'string' ? m.method : '(response)'
    let detail = ''
    if (m.method === 'tools/call' && typeof m.params?.name === 'string') detail = ` tool=${m.params.name}`
    if (m.method === 'resources/read' && typeof m.params?.uri === 'string') detail = ` uri=${m.params.uri}`
    console.log(`[mcp] ${new Date().toISOString()} ${method}${detail}`.slice(0, 300))
  }
}

// With AUTH_REQUIRED off (the default) `auth` is not needed and /mcp is open, exactly as before.
// With it on, `auth` must be given (createAuthFromConfig) and /mcp needs an access token issued
// for this server.
export function createApp(config: Config, services: AppServices = createServices(config), auth?: AuthRuntime): Express {
  if (config.auth.required && !auth) {
    throw new Error('AUTH_REQUIRED is on but no auth runtime was given: refusing to serve /mcp unprotected')
  }
  const app = express()
  app.disable('x-powered-by')

  // Liveness probe, before the host check so a probe works under any Host header.
  app.get('/healthz', (_req: Request, res: Response) => {
    res.status(200).json({ ok: true })
  })

  app.use(hostGuard(config.allowedHosts))
  if (auth) {
    app.use(clientIp())
    // Before express.json(): better-auth parses its own request bodies.
    mountAuthRoutes(app, auth)
    app.post('/mcp', requireAccessToken(auth))
  }
  app.use(express.json({ limit: '1mb' }))

  app.post('/mcp', async (req: Request, res: Response) => {
    if (config.logMcpRequests) logMcpRequest(req.body)
    const server = buildMcpServer(services)
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    })
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    try {
      await server.connect(transport)
      await transport.handleRequest(req, res, req.body)
    } catch (error) {
      console.error('[mcp] error handling request', error)
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null
        })
      }
    }
  })

  // Stateless server: no SSE stream to resume and no session to delete.
  app.all('/mcp', (_req: Request, res: Response) => {
    res.status(405).set('Allow', 'POST').json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed.' },
      id: null
    })
  })

  return app
}
