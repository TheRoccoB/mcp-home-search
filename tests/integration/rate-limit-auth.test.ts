import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { INVITED, loginForToken, startAuthServer, type AuthTestServer } from '../helpers/authServer.js'

// The /mcp rate limit with login on: a request with a valid token is counted against its user,
// after the token check; a request without one against its address. Many people share an address
// (ChatGPT calls from OpenAI's servers), so two users behind one address have separate budgets.

const SHARED_IP = '203.0.113.50'
const PER_USER = 3
const PER_IP = 2

function post(base: string, body: unknown, token?: string, ip = SHARED_IP): Promise<Response> {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'CF-Connecting-IP': ip,
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(body)
  })
}

const PING = { jsonrpc: '2.0', id: 1, method: 'ping' }
const TOOL_CALL = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'estimate_payment', arguments: { price: 400000 } } }

describe('/mcp rate limit with login on (tokens required)', () => {
  let server: AuthTestServer
  let tokenA: string
  let tokenB: string

  beforeAll(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    server = await startAuthServer({
      ALLOWED_EMAILS: `${INVITED},second.person@example.com,third.person@example.com,fourth.person@example.com`,
      MCP_RATE_LIMIT_PER_USER: String(PER_USER),
      MCP_RATE_LIMIT_PER_IP: String(PER_IP)
    })
    tokenA = await loginForToken(server)
    tokenB = await loginForToken(server, 'second.person@example.com')
  })

  afterAll(async () => {
    vi.restoreAllMocks()
    await server.close()
  })

  it('gives two users behind the same address separate budgets, and does not spend the address budget', async () => {
    for (let i = 0; i < PER_USER; i++) expect((await post(server.base, PING, tokenA)).status).toBe(200)
    const over = await post(server.base, PING, tokenA)
    expect(over.status).toBe(429)
    expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(((await over.json()) as { error: { message: string } }).error.message).toMatch(/^Too many requests; try again in \d+ seconds?\.$/)

    for (let i = 0; i < PER_USER; i++) expect((await post(server.base, PING, tokenB)).status).toBe(200)
    expect((await post(server.base, PING, tokenB)).status).toBe(429)
  })

  it('counts requests without a token by address: they get the usual 401 until the address is over', async () => {
    const ip = '203.0.113.60'
    for (let i = 0; i < PER_IP; i++) {
      const res = await post(server.base, PING, undefined, ip)
      expect(res.status).toBe(401)
      expect(res.headers.get('www-authenticate')).toMatch(/^Bearer /)
    }
    expect((await post(server.base, PING, undefined, ip)).status).toBe(429)
    // A signed-in user behind that same address is not affected.
    const third = await loginForToken(server, 'third.person@example.com')
    expect((await post(server.base, PING, third, ip)).status).toBe(200)
  })

  it('counts failed tokens against the address in their own budget, refused before the token check once spent', async () => {
    const ip = '203.0.113.70'
    // A signed-in user behind that address, seen before the flood.
    const fourth = await loginForToken(server, 'fourth.person@example.com')
    expect((await post(server.base, PING, fourth, ip)).status).toBe(200)

    const verify = vi.spyOn(server.runtime, 'verify')
    for (let i = 0; i < PER_IP; i++) expect((await post(server.base, PING, 'not-a-token', ip)).status).toBe(401)
    expect(verify).toHaveBeenCalledTimes(PER_IP)
    for (let i = 0; i < 5; i++) {
      const res = await post(server.base, PING, `garbage-${i}`, ip)
      expect(res.status).toBe(429)
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0)
    }
    // Refused up front: the flood no longer costs a token check.
    expect(verify).toHaveBeenCalledTimes(PER_IP)
    verify.mockRestore()

    // Requests without a token from that address still have their whole budget (the usual 401)...
    for (let i = 0; i < PER_IP; i++) expect((await post(server.base, PING, undefined, ip)).status).toBe(401)
    // ...and the signed-in user there still gets through, counted only against their own budget.
    for (let i = 1; i < PER_USER; i++) expect((await post(server.base, PING, fourth, ip)).status).toBe(200)
    expect((await post(server.base, PING, fourth, ip)).status).toBe(429)
  })
})

describe('/mcp rate limit with discovery open (AUTH_LIST_TOOLS_WITHOUT_TOKEN)', () => {
  let server: AuthTestServer

  beforeAll(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    server = await startAuthServer({ AUTH_LIST_TOOLS_WITHOUT_TOKEN: 'true', MCP_RATE_LIMIT_PER_IP: '3' })
  })

  afterAll(async () => {
    vi.restoreAllMocks()
    await server.close()
  })

  it('keeps the sign-in challenge under the limit, and shares one address budget across anonymous requests', async () => {
    expect((await post(server.base, PING)).status).toBe(200)
    const challenge = await post(server.base, TOOL_CALL)
    expect(challenge.status).toBe(200)
    const body = await challenge.json() as { result: { isError: boolean, _meta: Record<string, unknown> } }
    expect(body.result.isError).toBe(true)
    expect(body.result._meta['mcp/www_authenticate']).toBeDefined()
    expect((await post(server.base, PING)).status).toBe(200)
    expect((await post(server.base, TOOL_CALL)).status).toBe(429)
    expect((await post(server.base, PING)).status).toBe(429)
  })
})
