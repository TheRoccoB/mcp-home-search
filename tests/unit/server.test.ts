import type { AddressInfo } from 'node:net'
import http, { type Server } from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../../src/config.js'
import { createApp } from '../../src/server.js'
import { WIDGET_MIME, WIDGET_URI } from '../../src/widget.js'

let server: Server
let base: string

beforeAll(async () => {
  const app = createApp(loadConfig({ LOG_MCP_REQUESTS: 'false' }))
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise(resolve => server.close(resolve))
})

// fetch() does not let a caller set Host, so this uses node:http.
function statusWithHost(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Host': host, 'Content-Type': 'application/json' }
    }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end('{}')
  })
}

async function connect(): Promise<Client> {
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)))
  return client
}

describe('HTTP server', () => {
  it('answers GET /healthz with 200', async () => {
    const res = await fetch(`${base}/healthz`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  it('rejects a Host header that is not allowed, and accepts a configured one', async () => {
    expect(await statusWithHost('evil.example.org')).toBe(403)
    expect(await statusWithHost('homes.roccobalsamo.com')).not.toBe(403)
  })

  it('answers GET /mcp with 405 (stateless, no SSE stream)', async () => {
    const res = await fetch(`${base}/mcp`)
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('POST')
  })
})

function postRaw(body: string): Promise<{ status: number, type: string, text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Host': 'localhost', 'Content-Type': 'application/json' }
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        text += chunk
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']), text }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

describe('bad request bodies', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('answers malformed JSON with a JSON-RPC parse error, no stack trace, and logs no body', async () => {
    const logged: unknown[] = []
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(...args)
    })
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logged.push(...args)
    })
    const res = await postRaw('{bad-secret-body')
    expect(res.status).toBe(400)
    expect(res.type).toMatch(/^application\/json/)
    expect(JSON.parse(res.text)).toEqual({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null })
    expect(res.text).not.toMatch(/node_modules|at |SyntaxError/)
    expect(logged.map(String).join('\n')).not.toContain('bad-secret-body')
  })

  it('answers a body over the size limit with 413 JSON', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const res = await postRaw(JSON.stringify({ pad: 'x'.repeat(1_100_000) }))
    expect(res.status).toBe(413)
    expect(res.type).toMatch(/^application\/json/)
    expect(JSON.parse(res.text)).toMatchObject({ jsonrpc: '2.0', error: { code: -32600 }, id: null })
    expect(res.text).not.toContain('node_modules')
  })
})

describe('MCP over Streamable HTTP', () => {
  it('initializes and lists the home search tools with output schemas and the widget link', async () => {
    const client = await connect()
    try {
      expect(client.getServerVersion()?.name).toBe('mcp-home-search')
      expect(client.getServerVersion()?.title).toBe('Homes by Rocco')
      const { tools } = await client.listTools()
      expect(tools.map(t => t.name).sort()).toEqual(['estimate_payment', 'get_home_details', 'search_homes'])
      const search = tools.find(tool => tool.name === 'search_homes')
      expect(search?.outputSchema?.properties).toHaveProperty('funnel')
      expect(search?.annotations?.readOnlyHint).toBe(true)
      expect(search?._meta).toMatchObject({
        'ui': { resourceUri: WIDGET_URI },
        'openai/outputTemplate': WIDGET_URI
      })
    } finally {
      await client.close()
    }
  })

  it('serves the widget resource with the MCP Apps MIME type', async () => {
    const client = await connect()
    try {
      const { resources } = await client.listResources()
      expect(resources.map(r => r.uri)).toContain(WIDGET_URI)
      const read = await client.readResource({ uri: WIDGET_URI })
      const content = read.contents[0]
      expect(content?.mimeType).toBe(WIDGET_MIME)
      expect(content && 'text' in content ? content.text : '').toContain('<!DOCTYPE html>')
    } finally {
      await client.close()
    }
  })
})

describe('AUTH_REQUIRED=false (the default)', () => {
  it('leaves /mcp open and serves no login routes', async () => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } } })
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('www-authenticate')).toBeNull()
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server', '/login', '/api/auth/ok']) {
      expect((await fetch(`${base}${path}`)).status, path).toBe(404)
    }
  })

  it('refuses to build an app with AUTH_REQUIRED on but no auth runtime', () => {
    const config = loadConfig({
      AUTH_REQUIRED: 'true',
      PUBLIC_URL: 'https://homes.example.com',
      AUTH_SECRET: 'x'.repeat(32),
      ALLOWED_EMAILS: 'a@example.com'
    })
    expect(() => createApp(config)).toThrow(/unprotected/)
  })
})
