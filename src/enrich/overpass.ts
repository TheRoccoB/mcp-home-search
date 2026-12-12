import { createHash } from 'node:crypto'
import { ENRICHMENT_CACHE_TTL_MS, MemoryEnrichmentCache, type EnrichmentCache } from './cache.js'
import { SERVER_NAME, SERVER_VERSION } from '../version.js'

// Client for the public Overpass API (OpenStreetMap data). It is free and run by volunteers, so
// the client is deliberately gentle: every answer is cached for 30 days, only one request runs at
// a time with a pause between requests, each request has a timeout, and after a failure (busy
// server, rate limit, timeout) it stops asking for a while. Every failure surfaces as an
// OverpassUnavailableError, which the enrichment code turns into "unverified, enrichment
// unavailable" instead of an error for the user.
//
// Create ONE client per process and share it: the one-at-a-time rule and the pause only hold
// within a client.

export const OVERPASS_USER_AGENT
  = `${SERVER_NAME}/${SERVER_VERSION} (home search MCP server; +https://github.com/TheRoccoB/mcp-home-search)`

/** Server-side time limit written into every query, in seconds. */
export const OVERPASS_QUERY_TIMEOUT_S = 25

export interface OverpassElement {
  type: 'node' | 'way' | 'relation'
  id: number
  lat?: number
  lon?: number
  center?: { lat: number, lon: number }
  bounds?: { minlat: number, minlon: number, maxlat: number, maxlon: number }
  geometry?: Array<{ lat: number, lon: number } | null>
  tags?: Record<string, string>
}

export interface OverpassResult {
  elements: OverpassElement[]
  fromCache: boolean
}

export type OverpassFailure =
  | 'disabled'
  | 'cooling_down'
  | 'busy'
  | 'timeout'
  | 'rate_limited'
  | 'server_error'
  | 'bad_response'
  | 'network_error'

export class OverpassUnavailableError extends Error {
  constructor(readonly failure: OverpassFailure, detail: string) {
    super(`Overpass unavailable (${failure}): ${detail}`)
    this.name = 'OverpassUnavailableError'
  }
}

export interface OverpassClientOptions {
  enabled: boolean
  url: string
  cache?: EnrichmentCache
  /** Injected in tests to replay recordings; defaults to the global fetch. */
  fetch?: typeof fetch
  /** Client-side limit per request, in ms. Slightly above the server-side limit. */
  timeoutMs?: number
  /** Minimum pause between the end of one request and the start of the next, in ms. */
  minIntervalMs?: number
  /** After a failure, refuse to call the server for this long, in ms. */
  cooldownMs?: number
  /** Requests allowed to wait behind the running one; more fail at once as "busy". */
  maxQueue?: number
  maxResponseBytes?: number
  cacheTtlMs?: number
  userAgent?: string
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export interface OverpassStats {
  requests: number
  cacheHits: number
  failures: number
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

export function overpassCacheKey(query: string): string {
  return `overpass:v1:${createHash('sha256').update(query).digest('hex')}`
}

export class OverpassClient {
  private readonly cache: EnrichmentCache
  private readonly fetchFn: typeof fetch
  private readonly timeoutMs: number
  private readonly minIntervalMs: number
  private readonly cooldownMs: number
  private readonly maxQueue: number
  private readonly maxResponseBytes: number
  private readonly cacheTtlMs: number
  private readonly userAgent: string
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>

  private tail: Promise<unknown> = Promise.resolve()
  private waiting = 0
  private lastRequestEnd = -Infinity
  private cooldownUntil = -Infinity
  private lastFailure = ''
  readonly stats: OverpassStats = { requests: 0, cacheHits: 0, failures: 0 }

  constructor(private readonly options: OverpassClientOptions) {
    this.cache = options.cache ?? new MemoryEnrichmentCache()
    this.fetchFn = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    this.timeoutMs = options.timeoutMs ?? (OVERPASS_QUERY_TIMEOUT_S + 5) * 1000
    this.minIntervalMs = options.minIntervalMs ?? 1000
    this.cooldownMs = options.cooldownMs ?? 5 * 60 * 1000
    this.maxQueue = options.maxQueue ?? 8
    this.maxResponseBytes = options.maxResponseBytes ?? 16 * 1024 * 1024
    this.cacheTtlMs = options.cacheTtlMs ?? ENRICHMENT_CACHE_TTL_MS
    this.userAgent = options.userAgent ?? OVERPASS_USER_AGENT
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? defaultSleep
  }

  get enabled(): boolean {
    return this.options.enabled
  }

  /** Runs an Overpass QL query (with `[out:json]`), from the cache when possible. */
  async query(query: string): Promise<OverpassResult> {
    const key = overpassCacheKey(query)
    const cached = this.readCache(key)
    if (cached) return cached

    if (!this.options.enabled) {
      throw new OverpassUnavailableError('disabled', 'OpenStreetMap enrichment is turned off')
    }
    this.checkCooldown()
    if (this.waiting >= this.maxQueue) {
      throw new OverpassUnavailableError('busy', 'too many enrichment requests waiting')
    }

    this.waiting++
    const run = this.tail.then(async () => {
      this.waiting--
      // A request queued behind an identical one finds its answer here.
      const again = this.readCache(key)
      if (again) return again
      this.checkCooldown()
      const pause = this.lastRequestEnd + this.minIntervalMs - this.now()
      if (pause > 0) await this.sleep(pause)
      try {
        const elements = await this.fetchOnce(query, key)
        return { elements, fromCache: false }
      } finally {
        this.lastRequestEnd = this.now()
      }
    })
    // Keep the chain going whatever this request does.
    this.tail = run.catch(() => undefined)
    return run
  }

  private readCache(key: string): OverpassResult | undefined {
    const text = this.cache.get(key, this.now())
    if (text === undefined) return undefined
    try {
      const elements = parseElements(JSON.parse(text))
      this.stats.cacheHits++
      return { elements, fromCache: true }
    } catch {
      return undefined
    }
  }

  private checkCooldown(): void {
    if (this.now() < this.cooldownUntil) {
      throw new OverpassUnavailableError('cooling_down', `paused after an earlier failure (${this.lastFailure})`)
    }
  }

  private fail(failure: OverpassFailure, detail: string, cooldown: boolean): OverpassUnavailableError {
    this.stats.failures++
    if (cooldown) {
      this.cooldownUntil = this.now() + this.cooldownMs
      this.lastFailure = failure
    }
    return new OverpassUnavailableError(failure, detail)
  }

  private async fetchOnce(query: string, key: string): Promise<OverpassElement[]> {
    this.stats.requests++
    let response: Response
    try {
      response = await this.fetchFn(this.options.url, {
        method: 'POST',
        headers: {
          'User-Agent': this.userAgent,
          'Accept': 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8'
        },
        body: new URLSearchParams({ data: query }).toString(),
        signal: AbortSignal.timeout(this.timeoutMs)
      })
    } catch (error) {
      const name = (error as { name?: unknown })?.name
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw this.fail('timeout', `no answer within ${this.timeoutMs} ms`, true)
      }
      throw this.fail('network_error', (error as Error)?.message ?? String(error), true)
    }

    let text: string
    try {
      text = await response.text()
    } catch (error) {
      const name = (error as { name?: unknown })?.name
      const failure = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network_error'
      throw this.fail(failure, 'response body could not be read', true)
    }

    if (response.status === 429) throw this.fail('rate_limited', 'HTTP 429', true)
    if (response.status === 504) throw this.fail('busy', 'HTTP 504, server busy', true)
    if (response.status >= 500) throw this.fail('server_error', `HTTP ${response.status}`, true)
    // A 400 means our query is wrong: report it, but do not back off from the server.
    if (response.status !== 200) throw this.fail('bad_response', `HTTP ${response.status}`, false)
    if (text.length > this.maxResponseBytes) {
      throw this.fail('bad_response', `response larger than ${this.maxResponseBytes} bytes`, false)
    }

    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      throw this.fail('bad_response', 'response was not JSON', true)
    }
    // Overpass reports timeouts and memory limits as a 200 with a "remark"; the data is partial.
    const remark = (body as { remark?: unknown }).remark
    if (typeof remark === 'string' && /error|timed out|out of memory/i.test(remark)) {
      throw this.fail('server_error', `query did not finish: ${remark.slice(0, 200)}`, true)
    }
    let elements: OverpassElement[]
    try {
      elements = parseElements(body)
    } catch (error) {
      throw this.fail('bad_response', (error as Error).message, false)
    }
    this.cache.set(key, JSON.stringify({ elements }), this.now() + this.cacheTtlMs)
    return elements
  }
}

function parseElements(body: unknown): OverpassElement[] {
  const elements = (body as { elements?: unknown })?.elements
  if (!Array.isArray(elements)) throw new Error('response has no elements list')
  return elements.filter((e): e is OverpassElement => {
    const el = e as Partial<OverpassElement> | null
    return !!el && (el.type === 'node' || el.type === 'way' || el.type === 'relation') && typeof el.id === 'number'
  })
}

/** Builds the client from the app config ({ enabled, url } from loadConfig().overpass). */
export function createOverpassClient(
  config: { enabled: boolean, url: string },
  options: Omit<OverpassClientOptions, 'enabled' | 'url'> = {}
): OverpassClient {
  return new OverpassClient({ ...options, enabled: config.enabled, url: config.url })
}
