import type { AddressInfo } from 'node:net'
import http, { type Server } from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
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

describe('MCP over Streamable HTTP', () => {
  it('initializes and lists the placeholder tool with its output schema and widget link', async () => {
    const client = await connect()
    try {
      expect(client.getServerVersion()?.name).toBe('mcp-home-search')
      const { tools } = await client.listTools()
      const ping = tools.find(tool => tool.name === 'ping')
      expect(ping).toBeDefined()
      expect(ping?.outputSchema?.properties).toHaveProperty('serverTime')
      expect(ping?.annotations?.readOnlyHint).toBe(true)
      expect(ping?._meta).toMatchObject({
        'ui': { resourceUri: WIDGET_URI },
        'openai/outputTemplate': WIDGET_URI
      })
    } finally {
      await client.close()
    }
  })

  it('calls the placeholder tool and returns structuredContent', async () => {
    const client = await connect()
    try {
      const result = await client.callTool({ name: 'ping', arguments: {} })
      expect(result.isError).toBeFalsy()
      expect(result.structuredContent).toMatchObject({ ok: true, server: 'mcp-home-search' })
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
