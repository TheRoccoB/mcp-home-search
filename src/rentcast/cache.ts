import type { Storage } from '../storage/index.js'
import { RENTCAST_NAMESPACE, rentcastMigrations } from './migrations.js'
import { listingArraySchema, type RentCastListing } from './schema.js'

// Response cache keyed by the normalized query. Entries are fresh for 12 hours. Expired entries
// are kept: when a cap is hit or RentCast fails, the client serves them and marks them stale.

export const CACHE_TTL_MS = 12 * 60 * 60 * 1000

export interface CacheEntry {
  listings: RentCastListing[]
  totalCount: number | null
  fetchedAt: string
  fresh: boolean
}

export class ResponseCache {
  constructor(private readonly storage: Storage, private readonly ttlMs: number = CACHE_TTL_MS) {
    storage.migrate(RENTCAST_NAMESPACE, rentcastMigrations)
  }

  get(queryKey: string, now: Date): CacheEntry | null {
    const row = this.storage.db
      .prepare('SELECT body, total_count, fetched_at, expires_ms FROM rentcast_cache WHERE query_key = ?')
      .get(queryKey) as { body: string, total_count: number | null, fetched_at: string, expires_ms: number } | undefined
    if (!row) return null
    let body: unknown
    try {
      body = JSON.parse(row.body)
    } catch {
      return null // a damaged entry is treated as missing and replaced by the next fetch
    }
    const parsed = listingArraySchema.safeParse(body)
    if (!parsed.success) return null
    return {
      listings: parsed.data,
      totalCount: row.total_count,
      fetchedAt: row.fetched_at,
      fresh: now.getTime() < Number(row.expires_ms)
    }
  }

  /**
   * The most recently fetched cached copy of one listing, fresh or not, or null when no cached
   * response holds it. Used to show a home's details without spending a request.
   */
  findListing(id: string): { listing: RentCastListing, fetchedAt: string } | null {
    const needle = `"id":${JSON.stringify(id)}`
    const rows = this.storage.db
      .prepare('SELECT body, fetched_at FROM rentcast_cache WHERE instr(body, ?) > 0 ORDER BY fetched_ms DESC LIMIT 5')
      .all(needle) as { body: string, fetched_at: string }[]
    for (const row of rows) {
      let body: unknown
      try {
        body = JSON.parse(row.body)
      } catch {
        continue
      }
      const parsed = listingArraySchema.safeParse(body)
      const listing = parsed.success ? parsed.data.find(l => l.id === id) : undefined
      if (listing) return { listing, fetchedAt: row.fetched_at }
    }
    return null
  }

  put(queryKey: string, endpoint: string, listings: RentCastListing[], totalCount: number | null, now: Date): void {
    this.storage.db.prepare(`INSERT INTO rentcast_cache
        (query_key, endpoint, body, result_count, total_count, fetched_at, fetched_ms, expires_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (query_key) DO UPDATE SET
          endpoint = excluded.endpoint, body = excluded.body, result_count = excluded.result_count,
          total_count = excluded.total_count, fetched_at = excluded.fetched_at,
          fetched_ms = excluded.fetched_ms, expires_ms = excluded.expires_ms`)
      .run(queryKey, endpoint, JSON.stringify(listings), listings.length, totalCount, now.toISOString(), now.getTime(), now.getTime() + this.ttlMs)
  }
}
