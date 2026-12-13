import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../../src/config.js'
import { createServices, type AppServices } from '../../src/search/index.js'
import { createApp } from '../../src/server.js'
import { WIDGET_URI } from '../../src/widget.js'
import { loginForToken, startAuthServer, type AuthTestServer } from '../helpers/authServer.js'

// AUTH_LIST_TOOLS_WITHOUT_TOKEN: discovery (initialize, tools/list, the widget) without a token,
// everything else, tools/call above all, still behind a valid token. Every method, with and
// without a token, with the setting off and on (both challenge styles).

const SEARCH_ARGS = {
  locations: [{ city: 'Seattle', state: 'WA' }],
  listing_type: 'sale',
  mentioned_protected_characteristics: []
}

const REQUESTS: Record<string, { body: Record<string, unknown>, discovery: boolean }> = {
  'initialize': {
    discovery: true,
    body: { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } } }
  },
  'notifications/initialized': { discovery: true, body: { method: 'notifications/initialized' } },
  'ping': { discovery: true, body: { id: 2, method: 'ping' } },
  'tools/list': { discovery: true, body: { id: 3, method: 'tools/list' } },
  'resources/list': { discovery: true, body: { id: 4, method: 'resources/list' } },
  'resources/templates/list': { discovery: true, body: { id: 5, method: 'resources/templates/list' } },
  'resources/read': { discovery: true, body: { id: 6, method: 'resources/read', params: { uri: WIDGET_URI } } },
  'tools/call': { discovery: false, body: { id: 7, method: 'tools/call', params: { name: 'search_homes', arguments: SEARCH_ARGS } } },
  'tools/call estimate_payment': {
    discovery: false,
    body: { id: 8, method: 'tools/call', params: { name: 'estimate_payment', arguments: { price: 400000 } } }
  },
  'prompts/list': { discovery: false, body: { id: 9, method: 'prompts/list' } },
  'completion/complete': {
    discovery: false,
    body: { id: 10, method: 'completion/complete', params: { ref: { type: 'ref/resource', uri: WIDGET_URI }, argument: { name: 'version', value: '1' } } }
  },
  'logging/setLevel': { discovery: false, body: { id: 11, method: 'logging/setLevel', params: { level: 'debug' } } }
}

function post(base: string, body: unknown, token?: string): Promise<Response> {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(body)
  })
}

/** Services that record every property read once `recording` is on. */
function watchedServices(config: Parameters<typeof createServices>[0]): { services: AppServices, reads: string[], record: (on: boolean) => void } {
  const real = createServices(config)
  const reads: string[] = []
  let recording = false
  const services = new Proxy(real, {
    get(target, prop, receiver) {
      if (recording) reads.push(String(prop))
      return Reflect.get(target, prop, receiver) as unknown
    }
  })
  return {
    services,
    reads,
    record: (on) => {
      recording = on
    }
  }
}

interface Setup {
  server: AuthTestServer
  token: string
  reads: string[]
  record: (on: boolean) => void
}

async function setup(env: Record<string, string>): Promise<Setup> {
  let watched: ReturnType<typeof watchedServices> | undefined
  const server = await startAuthServer(env, (config) => {
    watched = watchedServices(config)
    return watched.services
  })
  const token = await loginForToken(server)
  return { server, token, reads: watched!.reads, record: watched!.record }
}

async function expectAnswered(res: Response, name: string): Promise<Record<string, unknown> | undefined> {
  if (name === 'notifications/initialized') {
    expect(res.status, name).toBe(202)
    return undefined
  }
  expect(res.status, name).toBe(200)
  return await res.json() as Record<string, unknown>
}

function expect401(res: Response, base: string, name: string): void {
  expect(res.status, name).toBe(401)
  expect(res.headers.get('www-authenticate'), name).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`)
}

describe.each([
  ['off (the default)', {}],
  ['on, tool-result challenge', { AUTH_LIST_TOOLS_WITHOUT_TOKEN: 'true' }],
  ['on, http-401 challenge', { AUTH_LIST_TOOLS_WITHOUT_TOKEN: 'true', AUTH_TOOL_CALL_CHALLENGE: 'http-401' }]
] as const)('AUTH_LIST_TOOLS_WITHOUT_TOKEN %s', (_label, env) => {
  const on = 'AUTH_LIST_TOOLS_WITHOUT_TOKEN' in env
  const toolResult = on && !('AUTH_TOOL_CALL_CHALLENGE' in env)
  let s: Setup

  beforeAll(async () => {
    s = await setup(env)
  })
  afterAll(async () => {
    await s.server.close()
  })

  for (const [name, { body, discovery }] of Object.entries(REQUESTS)) {
    it(`${name} without a token`, async () => {
      s.reads.length = 0
      s.record(true)
      const res = await post(s.server.base, { jsonrpc: '2.0', ...body })
      s.record(false)
      if (on && discovery) {
        const json = await expectAnswered(res, name)
        if (json) expect(json.error, name).toBeUndefined()
        return
      }
      if (toolResult && body.method === 'tools/call') {
        expect(res.status).toBe(200)
        const json = await res.json() as { id: unknown, result: { isError: boolean, structuredContent?: unknown, _meta: Record<string, string[]> } }
        expect(json.id).toBe(body.id)
        expect(json.result.isError).toBe(true)
        expect(json.result.structuredContent).toBeUndefined()
        const [challenge] = json.result._meta['mcp/www_authenticate']!
        expect(challenge).toMatch(/^Bearer resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp", error="[a-z_]+", error_description="[^"]+"$/)
        expect(res.headers.get('www-authenticate')).toBe(challenge)
      } else {
        expect401(res, s.server.base, name)
      }
      // Turned away before any MCP server was built: the services (listings, RentCast, photo
      // lookups, enrichment, usage counters) were not touched at all.
      expect(s.reads, name).toEqual([])
    })

    it(`${name} with a valid token`, async () => {
      const res = await post(s.server.base, { jsonrpc: '2.0', ...body }, s.token)
      expect(res.status, name).not.toBe(401)
      if (name === 'tools/call') {
        const json = await res.json() as { result: { isError?: boolean, structuredContent?: Record<string, unknown> } }
        expect(json.result.isError).toBeFalsy()
        expect(json.result.structuredContent).toHaveProperty('funnel')
      }
    })
  }

  it('turns away a discovery request carrying an invalid token (so the client refreshes or signs in)', async () => {
    expect401(await post(s.server.base, { jsonrpc: '2.0', ...REQUESTS['tools/list']!.body }, 'not-a-token'), s.server.base, 'tools/list')
  })

  it('needs a token for a batch that mixes discovery with a tool call', async () => {
    s.reads.length = 0
    s.record(true)
    const res = await post(s.server.base, [
      { jsonrpc: '2.0', ...REQUESTS['tools/list']!.body },
      { jsonrpc: '2.0', ...REQUESTS['tools/call']!.body }
    ])
    s.record(false)
    expect401(res, s.server.base, 'batch')
    expect(s.reads).toEqual([])
  })

  it(on ? 'marks every tool as needing OAuth' : 'adds no securitySchemes', async () => {
    const res = await post(s.server.base, { jsonrpc: '2.0', ...REQUESTS['tools/list']!.body }, s.token)
    const { result } = await res.json() as { result: { tools: { name: string, _meta?: Record<string, unknown> }[] } }
    expect(result.tools).toHaveLength(3)
    for (const tool of result.tools) {
      if (on) expect(tool._meta?.securitySchemes, tool.name).toEqual([{ type: 'oauth2' }])
      else expect(tool._meta?.securitySchemes, tool.name).toBeUndefined()
    }
  })
})

describe('AUTH_LIST_TOOLS_WITHOUT_TOKEN config', () => {
  it('defaults to off with the tool-result challenge, and rejects other challenge values', () => {
    const config = loadConfig({})
    expect(config.auth.listToolsWithoutToken).toBe(false)
    expect(config.auth.toolCallChallenge).toBe('tool-result')
    expect(() => loadConfig({ AUTH_TOOL_CALL_CHALLENGE: 'redirect' })).toThrow()
  })

  it('has no effect while AUTH_REQUIRED is off: /mcp stays open and tools carry no securitySchemes', async () => {
    const app = createApp(loadConfig({ LOG_MCP_REQUESTS: 'false', AUTH_LIST_TOOLS_WITHOUT_TOKEN: 'true' }))
    const server = await new Promise<Server>((resolve) => {
      const srv = app.listen(0, '127.0.0.1', () => resolve(srv))
    })
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const res = await post(base, { jsonrpc: '2.0', ...REQUESTS['tools/list']!.body })
      const { result } = await res.json() as { result: { tools: { _meta?: Record<string, unknown> }[] } }
      expect(result.tools.every(t => t._meta?.securitySchemes === undefined)).toBe(true)
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  })
})
