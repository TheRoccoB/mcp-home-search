import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { describe, expect, it } from 'vitest'
import { NetworkBlockedError, isLoopbackHost, takeBlockedNetworkAttempts } from '../setup/no-network.js'

// The guard itself (tests/setup/no-network.ts). Each test that triggers a block takes the
// recorded attempts, otherwise afterEach would (correctly) fail it.

describe('network guard', () => {
  it('blocks fetch to a real host', async () => {
    await expect(fetch('https://example.com/')).rejects.toThrow(NetworkBlockedError)
    expect(takeBlockedNetworkAttempts()).toEqual(['fetch https://example.com'])
  })

  it('blocks http.get and https.get', () => {
    expect(() => http.get('http://example.com/')).toThrow(NetworkBlockedError)
    expect(() => https.get('https://example.org/')).toThrow(NetworkBlockedError)
    expect(takeBlockedNetworkAttempts()).toHaveLength(2)
  })

  it('blocks a raw TCP connection to a public address', () => {
    expect(() => net.connect({ host: '93.184.215.14', port: 443 })).toThrow(NetworkBlockedError)
    expect(() => new net.Socket().connect(80, '1.1.1.1')).toThrow(NetworkBlockedError)
    expect(takeBlockedNetworkAttempts()).toHaveLength(2)
  })

  it('blocks DNS lookups of public names', async () => {
    expect(() => dns.lookup('example.com', () => {})).toThrow(NetworkBlockedError)
    await expect(dns.promises.lookup('example.com')).rejects.toThrow(NetworkBlockedError)
    await expect(dns.promises.resolve4('example.com')).rejects.toThrow(NetworkBlockedError)
    expect(takeBlockedNetworkAttempts()).toHaveLength(3)
  })

  it('records an attempt even when the caller swallows the error', async () => {
    await fetch('https://example.net/').catch(() => undefined)
    // Without this take, afterEach fails the test: swallowing does not hide a network call.
    expect(takeBlockedNetworkAttempts()).toEqual(['fetch https://example.net'])
  })

  it('still allows loopback, so tests can run this server locally', async () => {
    const server = http.createServer((_req, res) => res.end('ok'))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as net.AddressInfo
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`)
      expect(await res.text()).toBe('ok')
      const res2 = await fetch(`http://localhost:${port}/`).catch(() => undefined)
      // localhost may resolve to ::1 where the server is not listening; it must not be blocked either way.
      expect(res2 === undefined || res2.ok).toBe(true)
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
    expect(takeBlockedNetworkAttempts()).toEqual([])
  })

  it('classifies hosts', () => {
    for (const host of ['localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]', 'app.localhost']) {
      expect(isLoopbackHost(host), host).toBe(true)
    }
    for (const host of ['example.com', '10.0.0.1', '0.0.0.0', 'localhost.example.com', '128.0.0.1']) {
      expect(isLoopbackHost(host), host).toBe(false)
    }
  })
})
