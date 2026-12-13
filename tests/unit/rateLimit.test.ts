import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConfigError, loadConfig } from '../../src/config.js'
import { FixedWindowLimiter, RATE_WINDOW_MS } from '../../src/rateLimit.js'
import { createServices, type AppServices } from '../../src/search/index.js'
import { createApp } from '../../src/server.js'

// The /mcp flood guard: a fixed one-minute window per key, on an injected clock (no sleeping).

describe('FixedWindowLimiter', () => {
  it('lets the limit through, refuses the next with a retry time, and resets with the window', () => {
    let t = 1_000_000
    const limiter = new FixedWindowLimiter(3, () => t)
    expect([limiter.hit('a'), limiter.hit('a'), limiter.hit('a')].every(d => d.ok)).toBe(true)
    t += 20_000
    expect(limiter.hit('a')).toEqual({ ok: false, retryAfterSeconds: 40, firstInWindow: true })
    expect(limiter.hit('a')).toEqual({ ok: false, retryAfterSeconds: 40, firstInWindow: false })
    // Another key has its own budget.
    expect(limiter.hit('b').ok).toBe(true)
    t += 40_000
    expect(limiter.hit('a').ok).toBe(true)
  })

  it('never says to retry in less than a second', () => {
    let t = 0
    const limiter = new FixedWindowLimiter(1, () => t)
    limiter.hit('a')
    t = RATE_WINDOW_MS - 1
    expect(limiter.hit('a')).toMatchObject({ ok: false, retryAfterSeconds: 1 })
  })

  it('stays bounded: finished windows go first, then the oldest running one', () => {
    let t = 0
    const limiter = new FixedWindowLimiter(1, () => t, RATE_WINDOW_MS, 3)
    limiter.hit('old')
    t = RATE_WINDOW_MS
    limiter.hit('b')
    limiter.hit('c')
    limiter.hit('d') // 'old' has finished its window: dropped
    expect(limiter.size).toBe(3)
    expect(limiter.hit('b').ok).toBe(false) // still remembered
    for (let i = 0; i < 1000; i++) limiter.hit(`k${i}`)
    expect(limiter.size).toBe(3)
  })
})

describe('rate limit settings', () => {
  it('defaults to 120 per user and 300 per address a minute', () => {
    expect(loadConfig({}).mcpRateLimit).toEqual({ perUser: 120, perIp: 300 })
  })

  it('accepts 0 (off) and refuses junk or out-of-range values', () => {
    expect(loadConfig({ MCP_RATE_LIMIT_PER_USER: '0', MCP_RATE_LIMIT_PER_IP: '0' }).mcpRateLimit).toEqual({ perUser: 0, perIp: 0 })
    expect(() => loadConfig({ MCP_RATE_LIMIT_PER_USER: '-1' })).toThrow(ConfigError)
    expect(() => loadConfig({ MCP_RATE_LIMIT_PER_IP: 'lots' })).toThrow(ConfigError)
    expect(() => loadConfig({ MCP_RATE_LIMIT_PER_IP: '100001' })).toThrow(ConfigError)
  })
})

describe('/mcp rate limit (login off: every request counted by address)', () => {
  let server: Server | undefined
  let services: AppServices | undefined

  afterEach(async () => {
    vi.restoreAllMocks()
    if (server) await new Promise(resolve => server!.close(resolve))
    services?.close()
    server = undefined
    services = undefined
  })

  async function start(env: Record<string, string>, clock: { t: number }): Promise<string> {
    const config = loadConfig({ LOG_MCP_REQUESTS: 'false', ...env })
    services = createServices(config)
    const app = createApp(config, services, undefined, { rateLimit: { now: () => clock.t } })
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  const ping = (base: string, ip?: string) => fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      ...(ip ? { 'CF-Connecting-IP': ip } : {})
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
  })

  it('answers the request over the limit with 429, Retry-After and a JSON-RPC error, then resets', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const clock = { t: 5_000_000 }
    const base = await start({ MCP_RATE_LIMIT_PER_IP: '2' }, clock)
    expect((await ping(base, '198.51.100.7')).status).toBe(200)
    expect((await ping(base, '198.51.100.7')).status).toBe(200)
    clock.t += 15_000
    const over = await ping(base, '198.51.100.7')
    expect(over.status).toBe(429)
    expect(over.headers.get('retry-after')).toBe('45')
    expect(await over.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Too many requests; try again in 45 seconds.' },
      id: null
    })
    expect((await ping(base, '198.51.100.7')).status).toBe(429)
    // One log line per key per window, naming the address only.
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]![0])).toContain('ip=198.51.100.7')
    // Each refused request is counted for the usage monitor.
    expect([...services!.usage!.rateLimitedDays('2000-01-01').values()]).toEqual([2])

    // Another address has its own budget.
    expect((await ping(base, '198.51.100.8')).status).toBe(200)
    clock.t += 45_000
    expect((await ping(base, '198.51.100.7')).status).toBe(200)
  })

  it('does not limit /healthz, the install page or other routes', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const clock = { t: 0 }
    const base = await start({ MCP_RATE_LIMIT_PER_IP: '1', PUBLIC_URL: 'http://127.0.0.1' }, clock)
    await ping(base)
    expect((await ping(base)).status).toBe(429)
    for (let i = 0; i < 5; i++) {
      expect((await fetch(`${base}/healthz`)).status).toBe(200)
      expect((await fetch(`${base}/`)).status).not.toBe(429)
      expect((await fetch(`${base}/img/home/x`)).status).not.toBe(429)
      expect((await fetch(`${base}/mcp`)).status).toBe(405)
    }
  })

  it('0 turns the limit off', async () => {
    const clock = { t: 0 }
    const base = await start({ MCP_RATE_LIMIT_PER_IP: '0' }, clock)
    for (let i = 0; i < 20; i++) expect((await ping(base)).status).toBe(200)
  })
})
