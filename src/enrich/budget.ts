import type { SqlDatabase } from './cache.js'

// Hard caps on requests to Overpass. The public instance (overpass-api.de) asks for fewer than
// about 10,000 requests a day per user; these defaults stay at a tenth of that, so one busy day or a
// few retried searches cannot get the server's IP blocked. A request is counted when it is queued
// (before it is sent) and handed back only if it never goes out (answered from the cache while it
// waited, or dropped because its caller gave up). Counts live in SQLite, so a restart does not
// reset them. The windows are rolling: the last hour and the last 24 hours.

export const DEFAULT_OVERPASS_HOURLY_CAP = 150
export const DEFAULT_OVERPASS_DAILY_CAP = 1000
export const DEFAULT_OVERPASS_MAX_REQUESTS_PER_SEARCH = 10
/** Time allowed for all enrichment of one search, in ms. */
export const DEFAULT_OVERPASS_SEARCH_TIMEOUT_MS = 12_000

export const HOUR_MS = 60 * 60 * 1000
export const DAY_MS = 24 * HOUR_MS

/** When requests to Overpass were made (or reserved). */
export interface OverpassRequestLog {
  /** Requests at or after `since` (ms). */
  countSince(since: number): number
  /** Records one request at `at`; returns a handle for `remove`. */
  record(at: number): number
  /** Takes back a request that was never sent. */
  remove(handle: number): void
}

export class MemoryOverpassRequestLog implements OverpassRequestLog {
  private readonly entries = new Map<number, number>()
  private next = 1

  countSince(since: number): number {
    let n = 0
    for (const at of this.entries.values()) if (at >= since) n++
    return n
  }

  record(at: number): number {
    for (const [id, t] of this.entries) if (t < at - 2 * DAY_MS) this.entries.delete(id)
    const id = this.next++
    this.entries.set(id, at)
    return id
  }

  remove(handle: number): void {
    this.entries.delete(handle)
  }
}

/** The request log in the server's SQLite file (the same database as the enrichment cache). */
export class SqliteOverpassRequestLog implements OverpassRequestLog {
  constructor(private readonly db: SqlDatabase) {
    db.exec(`CREATE TABLE IF NOT EXISTS overpass_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL
    )`)
    db.exec('CREATE INDEX IF NOT EXISTS overpass_requests_at ON overpass_requests (at)')
  }

  countSince(since: number): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM overpass_requests WHERE at >= ?').get(since) as { n?: unknown } | undefined
    return Number(row?.n ?? 0)
  }

  record(at: number): number {
    // Rows older than two days no longer count toward any window.
    this.db.prepare('DELETE FROM overpass_requests WHERE at < ?').run(at - 2 * DAY_MS)
    const row = this.db.prepare('INSERT INTO overpass_requests (at) VALUES (?) RETURNING id').get(at) as { id: number | bigint }
    return Number(row.id)
  }

  remove(handle: number): void {
    this.db.prepare('DELETE FROM overpass_requests WHERE id = ?').run(handle)
  }
}

/** Requests one search may still send. Cache hits are free. */
export class SearchRequestBudget {
  private used = 0
  constructor(readonly limit: number) {}

  tryTake(): boolean {
    if (this.used >= this.limit) return false
    this.used++
    return true
  }

  refund(): void {
    if (this.used > 0) this.used--
  }
}
