import { createHash } from 'node:crypto'
import {
  DAY_MS,
  DEFAULT_OVERPASS_DAILY_CAP,
  DEFAULT_OVERPASS_HOURLY_CAP,
  DEFAULT_OVERPASS_MAX_REQUESTS_PER_SEARCH,
  DEFAULT_OVERPASS_SEARCH_TIMEOUT_MS,
  HOUR_MS,
  MemoryOverpassRequestLog,
  SqliteOverpassRequestLog,
  type OverpassRequestLog,
  type SearchRequestBudget
} from './budget.js'
import { ENRICHMENT_CACHE_TTL_MS, MemoryEnrichmentCache, SqliteEnrichmentCache, type EnrichmentCache } from './cache.js'
import { SERVER_NAME, SERVER_VERSION } from '../version.js'

// Client for the public Overpass API (OpenStreetMap data). It is free and run by volunteers, so
// the client is deliberately gentle: every answer is cached for 30 days, only one request runs at
// a time with a pause between requests, each request has a timeout, after a failure (busy
// server, rate limit, timeout) it stops asking for a while, and hard caps limit the requests per
// hour, per day and per search (src/enrich/budget.ts). A caller can pass an AbortSignal: a request
// whose caller has given up is dropped before it is sent. Every failure surfaces as an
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
  /** Relations with `out geom`: members, ways with their geometry. */
  members?: Array<{
    type: 'node' | 'way' | 'relation'
    ref: number
    role?: string
    lat?: number
    lon?: number
    geometry?: Array<{ lat: number, lon: number } | null>
  }>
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
  /** Over the response size limit. */
  | 'too_large'
  /** Over the hourly, daily or per-search request cap. Nothing was sent. */
  | 'capped'
  /** The caller's deadline passed (or it gave up) before the answer came. */
  | 'deadline'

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
  /** Hard caps on requests sent (cache hits are free), over a rolling hour and day. */
  hourlyCap?: number
  dailyCap?: number
  /** Default cap on requests one search may send (enrichHomes reads it). */
  maxRequestsPerSearch?: number
  /** Default time allowed for one search's enrichment, in ms (enrichHomes reads it). */
  searchTimeoutMs?: number
  /**
   * Where requests are counted. Defaults to a table in the cache's SQLite database when the cache
   * is a SqliteEnrichmentCache (so a restart keeps the count), else to memory.
   */
  requestLog?: OverpassRequestLog
  cacheTtlMs?: number
  userAgent?: string
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export interface OverpassStats {
  requests: number
  cacheHits: number
  failures: number
  /** Requests refused by a cap. */
  capped: number
  /** Requests dropped or abandoned because the caller gave up. */
  dropped: number
}

export interface OverpassLimits {
  hourlyCap: number
  dailyCap: number
  maxRequestsPerSearch: number
  searchTimeoutMs: number
}

export interface QueryOptions {
  /** The caller's deadline: once aborted, the request is dropped (if still queued) or abandoned. */
  signal?: AbortSignal
  /** The search's own request budget (see enrichHomes). */
  budget?: SearchRequestBudget
  /** False: do not read or write the whole-answer cache (the caller caches its own way). */
  cache?: boolean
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
  private readonly requestLog: OverpassRequestLog
  readonly limits: OverpassLimits
  private readonly cacheTtlMs: number
  private readonly userAgent: string
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>

  private tail: Promise<unknown> = Promise.resolve()
  private readonly inflight = new Map<string, Promise<OverpassResult>>()
  private waiting = 0
  private lastRequestEnd = -Infinity
  private cooldownUntil = -Infinity
  private lastFailure = ''
  readonly stats: OverpassStats = { requests: 0, cacheHits: 0, failures: 0, capped: 0, dropped: 0 }

  constructor(private readonly options: OverpassClientOptions) {
    this.cache = options.cache ?? new MemoryEnrichmentCache()
    this.fetchFn = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    this.timeoutMs = options.timeoutMs ?? (OVERPASS_QUERY_TIMEOUT_S + 5) * 1000
    this.minIntervalMs = options.minIntervalMs ?? 1000
    this.cooldownMs = options.cooldownMs ?? 5 * 60 * 1000
    this.maxQueue = options.maxQueue ?? 8
    this.maxResponseBytes = options.maxResponseBytes ?? 16 * 1024 * 1024
    this.requestLog = options.requestLog
      ?? (this.cache instanceof SqliteEnrichmentCache ? new SqliteOverpassRequestLog(this.cache.db) : new MemoryOverpassRequestLog())
    this.limits = {
      hourlyCap: options.hourlyCap ?? DEFAULT_OVERPASS_HOURLY_CAP,
      dailyCap: options.dailyCap ?? DEFAULT_OVERPASS_DAILY_CAP,
      maxRequestsPerSearch: options.maxRequestsPerSearch ?? DEFAULT_OVERPASS_MAX_REQUESTS_PER_SEARCH,
      searchTimeoutMs: options.searchTimeoutMs ?? DEFAULT_OVERPASS_SEARCH_TIMEOUT_MS
    }
    this.cacheTtlMs = options.cacheTtlMs ?? ENRICHMENT_CACHE_TTL_MS
    this.userAgent = options.userAgent ?? OVERPASS_USER_AGENT
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? defaultSleep
  }

  get enabled(): boolean {
    return this.options.enabled
  }

  /**
   * Runs an Overpass QL query (with `[out:json]`), from the cache when possible. A request that
   * would go to the server is first counted against the hourly, daily and per-search caps; over
   * any of them it fails at once with "capped" and nothing is sent.
   */
  async query(query: string, options: QueryOptions = {}): Promise<OverpassResult> {
    const key = overpassCacheKey(query)
    const useCache = options.cache !== false
    const { signal } = options
    if (useCache) {
      const cached = this.readCache(key)
      if (cached) return cached
      // The same query already waiting or running: share its answer, at no cost to any cap.
      const same = this.inflight.get(key)
      if (same) {
        const shared = same.then(r => ({ ...r, fromCache: true }))
        return signal ? raceAbort(shared, signal, deadlineError) : shared
      }
    }

    if (!this.options.enabled) {
      throw new OverpassUnavailableError('disabled', 'OpenStreetMap enrichment is turned off')
    }
    if (signal?.aborted) throw this.gaveUp()
    this.checkCooldown()
    if (this.waiting >= this.maxQueue) {
      throw new OverpassUnavailableError('busy', 'too many enrichment requests waiting')
    }
    const release = this.reserve(options.budget)

    this.waiting++
    const run = this.tail.then(async () => {
      this.waiting--
      let sent = false
      try {
        // The caller has gone: drop the request before it reaches the server.
        if (signal?.aborted) throw this.gaveUp()
        // A request queued behind an identical one finds its answer here.
        if (useCache) {
          const again = this.readCache(key)
          if (again) return again
        }
        this.checkCooldown()
        const pause = this.lastRequestEnd + this.minIntervalMs - this.now()
        if (pause > 0) await this.sleep(pause)
        if (signal?.aborted) throw this.gaveUp()
        sent = true
        try {
          const elements = await this.fetchOnce(query, key, useCache, signal)
          return { elements, fromCache: false }
        } finally {
          this.lastRequestEnd = this.now()
        }
      } finally {
        if (!sent) release()
      }
    })
    // Keep the chain going whatever this request does.
    this.tail = run.catch(() => undefined)
    if (useCache) {
      this.inflight.set(key, run)
      void run.finally(() => this.inflight.delete(key)).catch(() => undefined)
    }
    return signal ? raceAbort(run, signal, deadlineError) : run
  }

  /**
   * Values derived from Overpass answers (such as the roads near one home), kept in the same cache
   * for the same time as whole answers.
   */
  readDerived(key: string): string | undefined {
    const value = this.cache.get(key, this.now())
    if (value !== undefined) this.stats.cacheHits++
    return value
  }

  writeDerived(key: string, value: string): void {
    this.cache.set(key, value, this.now() + this.cacheTtlMs)
  }

  /** Counts one request against every cap, or throws "capped". Returns a function to hand it back. */
  private reserve(budget: SearchRequestBudget | undefined): () => void {
    const refuse = (detail: string) => {
      this.stats.capped++
      return new OverpassUnavailableError('capped', detail)
    }
    if (budget && !budget.tryTake()) throw refuse(`this search already used its ${budget.limit} map requests`)
    const now = this.now()
    const { hourlyCap, dailyCap } = this.limits
    let refusal: OverpassUnavailableError | undefined
    if (this.requestLog.countSince(now - HOUR_MS + 1) >= hourlyCap) {
      refusal = refuse(`the limit of ${hourlyCap} map requests an hour is reached`)
    } else if (this.requestLog.countSince(now - DAY_MS + 1) >= dailyCap) {
      refusal = refuse(`the limit of ${dailyCap} map requests a day is reached`)
    }
    if (refusal) {
      budget?.refund()
      throw refusal
    }
    const handle = this.requestLog.record(now)
    let released = false
    return () => {
      if (released) return
      released = true
      this.requestLog.remove(handle)
      budget?.refund()
    }
  }

  private gaveUp(): OverpassUnavailableError {
    this.stats.dropped++
    return deadlineError()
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

  private async fetchOnce(query: string, key: string, store: boolean, callerSignal?: AbortSignal): Promise<OverpassElement[]> {
    this.stats.requests++
    const timeout = AbortSignal.timeout(this.timeoutMs)
    const signal = callerSignal ? AbortSignal.any([timeout, callerSignal]) : timeout
    // Our own caller giving up is not the server's fault: no back-off then.
    const abortFailure = (detail: string) => callerSignal?.aborted
      ? (this.stats.failures++, deadlineError())
      : this.fail('timeout', detail, true)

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
        signal
      })
    } catch (error) {
      const name = (error as { name?: unknown })?.name
      if (name === 'TimeoutError' || name === 'AbortError' || signal.aborted) {
        throw abortFailure(`no answer within ${this.timeoutMs} ms`)
      }
      throw this.fail('network_error', (error as Error)?.message ?? String(error), true)
    }

    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined)
      if (response.status === 429) throw this.fail('rate_limited', 'HTTP 429', true)
      if (response.status === 504) throw this.fail('busy', 'HTTP 504, server busy', true)
      if (response.status >= 500) throw this.fail('server_error', `HTTP ${response.status}`, true)
      // A 400 means our query is wrong: report it, but do not back off from the server.
      throw this.fail('bad_response', `HTTP ${response.status}`, false)
    }

    // An answer over the limit is refused (and backed off from, so the next search does not
    // download it again): first by its declared length, then by counting bytes as they arrive.
    const tooLarge = () => this.fail('too_large', `response larger than ${this.maxResponseBytes} bytes`, true)
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > this.maxResponseBytes) {
      await response.body?.cancel().catch(() => undefined)
      throw tooLarge()
    }
    let text: string | undefined
    try {
      text = await readTextUpTo(response, this.maxResponseBytes)
    } catch (error) {
      const name = (error as { name?: unknown })?.name
      if (name === 'TimeoutError' || name === 'AbortError' || signal.aborted) throw abortFailure('response body could not be read in time')
      throw this.fail('network_error', 'response body could not be read', true)
    }
    if (text === undefined) throw tooLarge()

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
    if (store) this.cache.set(key, JSON.stringify({ elements }), this.now() + this.cacheTtlMs)
    return elements
  }
}

const deadlineError = () => new OverpassUnavailableError('deadline', 'the time allowed for map checks ran out')

/** Reads a body as UTF-8, or returns undefined (and stops reading) once it passes `maxBytes`. */
async function readTextUpTo(response: Response, maxBytes: number): Promise<string | undefined> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined)
      return undefined
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Settles with `run`, or rejects as soon as `signal` aborts (the queued work drops itself). */
function raceAbort<T>(run: Promise<T>, signal: AbortSignal, reason: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(reason())
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort, { once: true })
    run.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

function parseElements(body: unknown): OverpassElement[] {
  const elements = (body as { elements?: unknown })?.elements
  if (!Array.isArray(elements)) throw new Error('response has no elements list')
  return elements.filter((e): e is OverpassElement => {
    const el = e as Partial<OverpassElement> | null
    return !!el && (el.type === 'node' || el.type === 'way' || el.type === 'relation') && typeof el.id === 'number'
  })
}

/** Builds the client from the app config (loadConfig().overpass: switch, URL, caps, time limit). */
export function createOverpassClient(
  config: { enabled: boolean, url: string } & Partial<OverpassLimits>,
  options: Omit<OverpassClientOptions, 'enabled' | 'url'> = {}
): OverpassClient {
  const { enabled, url, ...limits } = config
  return new OverpassClient({ ...options, ...limits, enabled, url })
}
