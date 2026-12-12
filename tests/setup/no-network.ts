// Loaded before every test file (vitest.config.ts setupFiles). Blocks every outbound network
// connection (TCP, UDP and DNS): only loopback addresses and local (Unix) sockets are allowed, so
// tests can start this server on 127.0.0.1 and talk to it, and nothing else. A blocked attempt
// throws, and is also recorded so a test that swallows the error still fails in afterEach.
import dgram from 'node:dgram'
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

/** The "any address" literals. Resolving one is not a network call: Node 22 looks up a UDP socket's
 * own bind address (0.0.0.0 or ::) through dns.lookup before the first send. */
function isUnspecifiedAddress(host: string): boolean {
  return host === '0.0.0.0' || host === '::'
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
  if (typeof hostname === 'string' && !isLoopbackHost(hostname) && !isUnspecifiedAddress(hostname)) throw record(`dns ${hostname}`)
  return originalLookup.call(dns, hostname, ...rest)
} as unknown as typeof dns.lookup

dns.promises.lookup = async function (hostname: unknown, ...rest: unknown[]) {
  if (typeof hostname === 'string' && !isLoopbackHost(hostname) && !isUnspecifiedAddress(hostname)) throw record(`dns ${hostname}`)
  return originalPromisesLookup.call(dns.promises, hostname, ...rest)
} as unknown as typeof dns.promises.lookup

// Every resolve* and reverse: the module-level functions, the dns.promises ones, and the methods
// of every Resolver instance (the module-level ones are bound to a default Resolver, so patching
// them alone leaves `new dns.Resolver()` free to send queries).
const DNS_QUERY_NAMES = new Set(['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTlsa', 'resolveTxt', 'reverse'])
for (const target of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
  for (let o: object | null = target; o && o !== Object.prototype; o = Object.getPrototypeOf(o) as object | null) {
    for (const name of Object.getOwnPropertyNames(o)) {
      if (/^(resolve|reverse)/.test(name)) DNS_QUERY_NAMES.add(name)
    }
  }
}
for (const name of DNS_QUERY_NAMES) {
  const blocked = (query: unknown): never => {
    throw record(`dns ${name} ${String(query)}`)
  }
  const rejecting = async (query: unknown): Promise<never> => blocked(query)
  ;(dns as unknown as Record<string, unknown>)[name] = blocked
  ;(dns.Resolver.prototype as unknown as Record<string, unknown>)[name] = blocked
  ;(dns.promises as unknown as Record<string, unknown>)[name] = rejecting
  ;(dns.promises.Resolver.prototype as unknown as Record<string, unknown>)[name] = rejecting
}

// lookupService does a reverse lookup (getnameinfo), which can query DNS for a public address.
const originalLookupService = dns.lookupService as unknown as LookupFn
const originalPromisesLookupService = dns.promises.lookupService as unknown as LookupFn
dns.lookupService = function (address: unknown, ...rest: unknown[]) {
  if (!isLoopbackHost(String(address))) throw record(`dns lookupService ${String(address)}`)
  return originalLookupService.call(dns, address, ...rest)
} as unknown as typeof dns.lookupService
dns.promises.lookupService = async function (address: unknown, ...rest: unknown[]) {
  if (!isLoopbackHost(String(address))) throw record(`dns lookupService ${String(address)}`)
  return originalPromisesLookupService.call(dns.promises, address, ...rest)
} as unknown as typeof dns.promises.lookupService

// UDP: send(msg, [offset, length,] port, [address], [cb]) and connect(port, [address], [cb]).
// A connected socket sends without an address; connect() was already checked.
type DgramFn = (...args: unknown[]) => unknown
const originalDgramSend = dgram.Socket.prototype.send as unknown as DgramFn
const originalDgramConnect = dgram.Socket.prototype.connect as unknown as DgramFn

function udpAddressOf(args: unknown[]): unknown {
  return typeof args[1] === 'number' && typeof args[2] === 'number' && typeof args[3] === 'number' ? args[4] : args[2]
}

dgram.Socket.prototype.send = function (this: dgram.Socket, ...args: unknown[]) {
  const address = udpAddressOf(args)
  if (typeof address === 'string' && !isLoopbackHost(address)) throw record(`udp ${address}`)
  return originalDgramSend.apply(this, args)
} as unknown as typeof dgram.Socket.prototype.send

dgram.Socket.prototype.connect = function (this: dgram.Socket, ...args: unknown[]) {
  const address = args[1]
  if (typeof address === 'string' && !isLoopbackHost(address)) throw record(`udp connect ${address}`)
  return originalDgramConnect.apply(this, args)
} as unknown as typeof dgram.Socket.prototype.connect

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
