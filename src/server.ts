import type { DatabaseSync } from 'node:sqlite'
import express, { type Express, type NextFunction, type Request, type Response } from 'express'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  clientIp,
  mountAuthRoutes,
  OAUTH_TOOL_META,
  requireAccessToken,
  requireAccessTokenExceptDiscovery,
  type AuthRuntime
} from './auth/index.js'
import type { Config } from './config.js'
import { hostGuard } from './hostCheck.js'
import { registerImageRoutes } from './images.js'
import { INSTALL_IMAGE_DIR, installPublicUrl, registerInstallPage, repositoryUrlFromPackageJson } from './installPage.js'
import { mcpRateLimits } from './rateLimit.js'
import { createServices, type AppServices } from './search/index.js'
import { registerMonitorHostGate, registerStatsRoute, type StatsRouteOptions, type StatsSources } from './stats/index.js'
import { registerTools, type ToolBuildInfo } from './tools/index.js'
import { SERVER_NAME, SERVER_TITLE, SERVER_VERSION } from './version.js'
import { registerWidget, widgetCsp } from './widget.js'

// A fresh MCP server per request: the server is stateless, so nothing from one call can leak
// into the next. `services` (listing source, caches, spend ledger) is built once per process.
// `toolMeta` is added to every tool's _meta (the OAuth securitySchemes while discovery is open).
// `build.commit` is the server's short commit hash (config.commit), shown small in the widget.
export function buildMcpServer(services: AppServices, toolMeta: Record<string, unknown> = {}, build: ToolBuildInfo = {}): McpServer {
  const server = new McpServer({ name: SERVER_NAME, title: SERVER_TITLE, version: SERVER_VERSION })
  registerWidget(server, widgetCsp({ imageOrigin: services.imageBaseUrl, mapTileUrl: services.mapTileUrl ?? null }))
  registerTools(server, services, toolMeta, build)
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

export interface AppOptions {
  /**
   * The server's SQLite database, read by the usage monitor (photo counts, recent requests) in live
   * mode. main.ts opens its own connection; without one the monitor shows RentCast counts only.
   */
  monitorDb?: DatabaseSync
  /** Test hooks for the Cloudflare Access check on /stats. */
  stats?: StatsRouteOptions
  /** Test hooks for the /mcp rate limit (src/rateLimit.ts). */
  rateLimit?: { now?: () => number, maxKeys?: number }
}

/** What the usage monitor reads: the same for the page and for the alert check. */
export function monitorSources(config: Config, services: Pick<AppServices, 'dataMode' | 'usage' | 'ledger' | 'mapData'>, extra: {
  db?: DatabaseSync
  mail?: AuthRuntime['budget']
} = {}): StatsSources {
  return {
    dataMode: services.dataMode,
    rentcastEnabled: config.rentcast.enabled,
    photos: config.photos,
    alertsConfigured: config.alerts.webhookUrl !== undefined,
    ...(config.commit ? { commit: config.commit } : {}),
    ...(services.usage ? { usage: services.usage } : {}),
    ...(services.ledger ? { ledger: services.ledger } : {}),
    ...(services.mapData !== undefined ? { mapData: services.mapData } : {}),
    ...(extra.db ? { db: extra.db } : {}),
    ...(extra.mail ? { mail: extra.mail } : {})
  }
}

// With AUTH_REQUIRED off (the default) `auth` is not needed and /mcp is open, exactly as before.
// With it on, `auth` must be given (createAuthFromConfig) and /mcp needs an access token issued
// for this server.
export function createApp(config: Config, services: AppServices = createServices(config), auth?: AuthRuntime, options: AppOptions = {}): Express {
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
  // The usage monitor's own hostname serves the monitor and nothing else (off unless configured).
  registerMonitorHostGate(app, config)
  // Before the login check: the widget loads these images without a token. They only serve what
  // is already stored (or a 404 stub while Street View is off): photo lookups, which spend, happen
  // only inside search_homes, behind the login.
  registerImageRoutes(app, config, services.photos)
  // The install page at `/` and its screenshots: static, built from config only, no login. Not
  // served without a public URL (it would have to guess the address). better-auth answers only
  // under /api/auth and /.well-known, so nothing here overlaps it.
  registerInstallPage(app, {
    publicUrl: installPublicUrl(config),
    repositoryUrl: repositoryUrlFromPackageJson(),
    monitorUrl: config.monitorUrl,
    imageDir: INSTALL_IMAGE_DIR
  })
  // Flood guard on /mcp (MCP_RATE_LIMIT_PER_*): by address before the token check, by user after it.
  const rateLimits = mcpRateLimits({
    ...config.mcpRateLimit,
    auth: auth !== undefined,
    onLimited: () => services.usage?.recordRateLimited(),
    ...options.rateLimit
  })
  app.post('/mcp', rateLimits.beforeAuth)
  if (auth) {
    app.use(clientIp())
    // Before express.json(): better-auth parses its own request bodies.
    mountAuthRoutes(app, auth)
    if (config.auth.listToolsWithoutToken) {
      // AUTH_LIST_TOOLS_WITHOUT_TOKEN: the gate reads the JSON-RPC method, so the body is parsed
      // first (same 1 MB limit as below). Discovery goes through without a token; tools/call and
      // everything else still need one.
      app.post('/mcp', express.json({ limit: '1mb' }), requireAccessTokenExceptDiscovery(auth, config.auth.toolCallChallenge))
    } else {
      app.post('/mcp', requireAccessToken(auth))
    }
    app.post('/mcp', rateLimits.afterAuth)
  }
  const toolMeta: Record<string, unknown> = auth && config.auth.listToolsWithoutToken ? OAUTH_TOOL_META : {}
  app.use(express.json({ limit: '1mb' }))

  app.post('/mcp', async (req: Request, res: Response) => {
    if (config.logMcpRequests) logMcpRequest(req.body)
    const server = buildMcpServer(services, toolMeta, { commit: config.commit?.slice(0, 7) })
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
      console.error('[mcp] error handling request:', error instanceof Error ? error.name : typeof error)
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

  // Off unless STATS_ENABLED; see src/stats/http.ts for why it relies on Cloudflare Access.
  registerStatsRoute(app, config, monitorSources(config, services, {
    ...(options.monitorDb ? { db: options.monitorDb } : {}),
    ...(auth ? { mail: auth.budget } : {})
  }), options.stats)

  // Last: errors thrown before a route answers, mostly from express.json(). Without this, Express
  // answers with an HTML stack trace (server paths, dependency versions) and logs the error object,
  // which carries the raw request body.
  app.use(jsonRpcErrorHandler)

  return app
}

function jsonRpcError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null })
}

// Logs only the error's type (set by body-parser, e.g. entity.parse.failed), never its message,
// stack or body.
export function jsonRpcErrorHandler(err: unknown, _req: Request, res: Response, next: NextFunction): void {
  const e = (err && typeof err === 'object' ? err : {}) as { type?: unknown, status?: unknown }
  const type = typeof e.type === 'string' ? e.type : 'unknown'
  console.error(`[http] request error type=${type}`)
  if (res.headersSent) {
    next(err)
    return
  }
  const status = typeof e.status === 'number' ? e.status : 500
  if (type === 'entity.parse.failed') jsonRpcError(res, 400, -32700, 'Parse error')
  else if (type === 'entity.too.large') jsonRpcError(res, 413, -32600, 'Request body too large')
  else if (status >= 400 && status < 500) jsonRpcError(res, status, -32600, 'Invalid Request')
  else jsonRpcError(res, 500, -32603, 'Internal server error')
}
