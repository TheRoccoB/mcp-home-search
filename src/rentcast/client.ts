import type { Config } from '../config.js'
import type { Storage } from '../storage/index.js'
import { CACHE_TTL_MS, ResponseCache } from './cache.js'
import { RequestLedger, type BudgetStatus } from './ledger.js'
import { ENDPOINTS, normalizeQuery, queryKey, toSearchParams, type ListingQuery, type ListingQueryInput } from './query.js'
import { listingArraySchema } from './schema.js'
import type { ListingSearchResult, ListingSource, RefusalReason } from './source.js'

export const RENTCAST_BASE_URL = 'https://api.rentcast.io'

export class RentCastError extends Error {
  constructor(message: string, readonly httpStatus: number | null) {
    super(message)
    this.name = 'RentCastError'
  }
}

export interface RentCastClientOptions {
  config: Config['rentcast']
  storage: Storage
  /** Injected in tests; defaults to the global fetch. */
  fetch?: typeof fetch
  now?: () => Date
  baseUrl?: string
  cacheTtlMs?: number
  timeoutMs?: number
}

const REFUSAL_MESSAGES: Record<RefusalReason, string> = {
  'disabled': 'Live listing requests are turned off (RENTCAST_ENABLED is false).',
  'no-api-key': 'Live listing requests are on but no RentCast API key is set.',
  'monthly-cap': 'The monthly RentCast request cap is used up.',
  'daily-cap': 'The daily RentCast request cap is used up.'
}

/**
 * The live RentCast listings client. Order of checks for every search:
 * 1. a fresh cached response for the same normalized query is returned without a request;
 * 2. otherwise a request is allowed only if the feature is on, a key is set and both caps have
 *    room, and a ledger row is written before it is sent;
 * 3. when no request is allowed, or it fails, an expired cached response is served and marked
 *    `stale-cache`; with nothing cached the result is empty and `refused` or `error` says why.
 * It never throws for a RentCast failure; it throws only for an invalid query (a ZodError).
 */
export class RentCastClient implements ListingSource {
  readonly ledger: RequestLedger
  readonly cache: ResponseCache
  private readonly config: Config['rentcast']
  private readonly fetchImpl: typeof fetch
  private readonly now: () => Date
  private readonly baseUrl: string
  private readonly timeoutMs: number
  /** Searches waiting on RentCast, by query key, so identical concurrent searches share one request. */
  private readonly inFlight = new Map<string, Promise<ListingSearchResult>>()

  constructor(options: RentCastClientOptions) {
    this.config = options.config
    this.ledger = new RequestLedger(options.storage, options.config)
    this.cache = new ResponseCache(options.storage, options.cacheTtlMs ?? CACHE_TTL_MS)
    this.fetchImpl = options.fetch ?? ((...args) => globalThis.fetch(...args))
    this.now = options.now ?? (() => new Date())
    this.baseUrl = options.baseUrl ?? RENTCAST_BASE_URL
    this.timeoutMs = options.timeoutMs ?? 20_000
  }

  budget(): BudgetStatus {
    return this.ledger.status(this.now())
  }

  async search(input: ListingQueryInput): Promise<ListingSearchResult> {
    const query = normalizeQuery(input)
    const key = queryKey(query)
    // Two identical searches at the same time (a model calling a tool twice in parallel) would
    // otherwise both miss the cache and spend two requests on the same answer.
    const pending = this.inFlight.get(key)
    if (pending) return pending
    const promise = this.searchNormalized(query, key)
    this.inFlight.set(key, promise)
    try {
      return await promise
    } finally {
      this.inFlight.delete(key)
    }
  }

  private async searchNormalized(query: ListingQuery, key: string): Promise<ListingSearchResult> {
    const now = this.now()
    const cached = this.cache.get(key, now)

    const base = { query, queryKey: key, totalCount: null, refused: null, error: null }
    const fromCache = (stale: boolean, extra: Partial<ListingSearchResult>, budget: BudgetStatus): ListingSearchResult => ({
      ...base,
      listings: cached!.listings,
      source: stale ? 'stale-cache' : 'cache',
      dataAsOf: cached!.fetchedAt,
      fullPage: cached!.listings.length >= query.limit,
      totalCount: cached!.totalCount,
      budget,
      ...extra
    })
    const empty = (extra: Partial<ListingSearchResult>, budget: BudgetStatus): ListingSearchResult => ({
      ...base,
      listings: [],
      source: 'none',
      dataAsOf: null,
      fullPage: false,
      budget,
      ...extra
    })

    if (cached?.fresh) return fromCache(false, {}, this.ledger.status(now))

    const refuse = (reason: RefusalReason, budget: BudgetStatus): ListingSearchResult => {
      const refused = { reason, message: REFUSAL_MESSAGES[reason] }
      return cached ? fromCache(true, { refused }, budget) : empty({ refused }, budget)
    }
    if (!this.config.enabled) return refuse('disabled', this.ledger.status(now))
    if (!this.config.apiKey) return refuse('no-api-key', this.ledger.status(now))

    const endpoint = ENDPOINTS[query.kind]
    const reservation = this.ledger.reserve(now, endpoint, key)
    if (reservation.id === null) return refuse(reservation.status.exhausted!, reservation.status)
    const ledgerId = reservation.id

    try {
      const url = `${this.baseUrl}${endpoint}?${toSearchParams(query).toString()}`
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { 'Accept': 'application/json', 'X-Api-Key': this.config.apiKey },
        signal: AbortSignal.timeout(this.timeoutMs)
      })
      if (!response.ok) {
        // The body of an error is RentCast's short JSON message; it never holds the key.
        const text = (await response.text().catch(() => '')).slice(0, 300)
        throw new RentCastError(`RentCast answered ${response.status}: ${text}`, response.status)
      }
      const parsed = listingArraySchema.safeParse(await response.json())
      if (!parsed.success) throw new RentCastError('RentCast returned a response in an unexpected shape', response.status)
      const totalHeader = response.headers.get('x-total-count')
      const totalCount = totalHeader !== null && /^\d+$/.test(totalHeader) ? Number(totalHeader) : null
      this.cache.put(key, endpoint, parsed.data, totalCount, now)
      this.ledger.settle(ledgerId, 'ok', { httpStatus: response.status, resultCount: parsed.data.length })
      return {
        ...base,
        listings: parsed.data,
        source: 'live',
        dataAsOf: now.toISOString(),
        fullPage: parsed.data.length >= query.limit,
        totalCount,
        budget: this.ledger.status(now)
      }
    } catch (err) {
      const status = err instanceof RentCastError ? err.httpStatus : null
      const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
      this.ledger.settle(ledgerId, 'error', { ...(status === null ? {} : { httpStatus: status }), note: message })
      const budget = this.ledger.status(now)
      return cached ? fromCache(true, { error: message }, budget) : empty({ error: message }, budget)
    }
  }
}
