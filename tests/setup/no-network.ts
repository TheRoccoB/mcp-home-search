// Loaded before every test file (vitest.config.ts setupFiles). Blocks every outbound network
// connection: only loopback addresses and local (Unix) sockets are allowed, so tests can start
// this server on 127.0.0.1 and talk to it, and nothing else. A blocked attempt throws, and is
// also recorded so a test that swallows the error still fails in afterEach.
import dns from 'node:dns'
import net from 'node:net'
import { afterEach } from 'vitest'

export class NetworkBlockedError extends Error {
  constructor(target: string) {
    super(`Network access blocked in tests: ${target}. Use a recorded fixture instead.`)
    this.name = 'NetworkBlockedError'
  }
}

const ATTEMPTS = Symbol.for('mcp-home-search.blockedNetworkAttempts')
type GlobalWithAttempts = typeof globalThis & { [ATTEMPTS]?: string[] }
const g = globalThis as GlobalWithAttempts
g[ATTEMPTS] ??= []

function record(target: string): NetworkBlockedError {
  g[ATTEMPTS]!.push(target)
  return new NetworkBlockedError(target)
}

/** Returns and clears the blocked attempts so far (for tests that expect a block). */
export function takeBlockedNetworkAttempts(): string[] {
  const attempts = g[ATTEMPTS]!.splice(0)
  return attempts
}

export function isLoopbackHost(host: string | undefined | null): boolean {
  if (host === undefined || host === null || host === '') return true // Node defaults to localhost
  const h = host.toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true
  if (/^127(?:\.\d{1,3}){3}$/.test(h)) return true
  if (/^::ffff:127(?:\.\d{1,3}){3}$/.test(h)) return true
  return false
}

// net.Socket#connect is what http, https, tls and undici (fetch) all end up calling.
type ConnectFn = (...args: unknown[]) => net.Socket
const originalConnect = net.Socket.prototype.connect as unknown as ConnectFn

function targetOf(args: unknown[]): { local: boolean, target: string } {
  let first = args[0]
  // net.connect() passes normalized [options, callback] arrays.
  if (Array.isArray(first)) first = first[0]
  if (typeof first === 'string' && !/^\d+$/.test(first)) return { local: true, target: first } // Unix socket path
  if (typeof first === 'number' || typeof first === 'string') {
    const host = typeof args[1] === 'string' ? args[1] : undefined
    return { local: isLoopbackHost(host), target: `${host ?? 'localhost'}:${first}` }
  }
  if (first && typeof first === 'object') {
    const o = first as { path?: unknown, host?: unknown, port?: unknown }
    if (typeof o.path === 'string') return { local: true, target: o.path }
    const host = typeof o.host === 'string' ? o.host : undefined
    return { local: isLoopbackHost(host), target: `${host ?? 'localhost'}:${String(o.port)}` }
  }
  return { local: false, target: 'unknown target' }
}

net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const { local, target } = targetOf(args)
  if (!local) throw record(`connect ${target}`)
  return originalConnect.apply(this, args)
} as unknown as typeof net.Socket.prototype.connect

// DNS: refuse to resolve anything but local names, so no query leaves the machine either.
type LookupFn = (...args: unknown[]) => unknown
const originalLookup = dns.lookup as unknown as LookupFn
const originalPromisesLookup = dns.promises.lookup as unknown as LookupFn

dns.lookup = function (hostname: unknown, ...rest: unknown[]) {
  if (typeof hostname === 'string' && !isLoopbackHost(hostname)) throw record(`dns ${hostname}`)
  return originalLookup.call(dns, hostname, ...rest)
} as unknown as typeof dns.lookup

dns.promises.lookup = async function (hostname: unknown, ...rest: unknown[]) {
  if (typeof hostname === 'string' && !isLoopbackHost(hostname)) throw record(`dns ${hostname}`)
  return originalPromisesLookup.call(dns.promises, hostname, ...rest)
} as unknown as typeof dns.promises.lookup

for (const name of ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveMx', 'resolveTxt', 'resolveSrv', 'resolveNs'] as const) {
  const blocked = (hostname: unknown) => {
    throw record(`dns ${name} ${String(hostname)}`)
  }
  ;(dns as unknown as Record<string, unknown>)[name] = blocked
  ;(dns.promises as unknown as Record<string, unknown>)[name] = async (hostname: unknown) => blocked(hostname)
}

// fetch: fail fast with a clear message (the socket patch above would also stop it).
const originalFetch = globalThis.fetch
globalThis.fetch = async function (input: string | URL | Request, init?: RequestInit) {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (!isLoopbackHost(url.hostname)) throw record(`fetch ${url.origin}`)
  return originalFetch(input, init)
} as typeof fetch

// Any blocked attempt fails the test it happened in, even if the code under test caught the error.
afterEach(() => {
  const attempts = takeBlockedNetworkAttempts()
  if (attempts.length > 0) {
    throw new NetworkBlockedError(`this test tried to reach the network (${attempts.join(', ')})`)
  }
})
