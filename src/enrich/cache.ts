// Cache for Overpass responses (kept 30 days by default). Two stores: one in memory, for tests
// and local runs, and one on a SQLite table. The SQLite store takes any database object with
// `exec` and `prepare(...).get/run`, which both `node:sqlite` (DatabaseSync) and better-sqlite3
// provide, so it does not choose the driver for the rest of the app.

export const ENRICHMENT_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000

export interface EnrichmentCache {
  /** The cached value, or undefined when missing or expired at `now`. */
  get(key: string, now: number): string | undefined
  set(key: string, value: string, expiresAt: number): void
}

export class MemoryEnrichmentCache implements EnrichmentCache {
  private readonly entries = new Map<string, { value: string, expiresAt: number }>()

  get(key: string, now: number): string | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= now) {
      this.entries.delete(key)
      return undefined
    }
    return entry.value
  }

  set(key: string, value: string, expiresAt: number): void {
    this.entries.set(key, { value, expiresAt })
  }

  get size(): number {
    return this.entries.size
  }
}

/** The part of a synchronous SQLite driver this store uses. */
export interface SqlDatabase {
  exec(sql: string): unknown
  prepare(sql: string): {
    get(...params: unknown[]): unknown
    run(...params: unknown[]): unknown
  }
}

export class SqliteEnrichmentCache implements EnrichmentCache {
  /** Public so the Overpass request log can live in the same database. */
  constructor(readonly db: SqlDatabase) {
    db.exec(`CREATE TABLE IF NOT EXISTS enrichment_cache (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`)
    db.exec('CREATE INDEX IF NOT EXISTS enrichment_cache_expires ON enrichment_cache (expires_at)')
  }

  get(key: string, now: number): string | undefined {
    const row = this.db
      .prepare('SELECT value FROM enrichment_cache WHERE key = ? AND expires_at > ?')
      .get(key, now) as { value?: unknown } | undefined
    return typeof row?.value === 'string' ? row.value : undefined
  }

  set(key: string, value: string, expiresAt: number): void {
    this.db
      .prepare(`INSERT INTO enrichment_cache (key, value, created_at, expires_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, created_at = excluded.created_at,
        expires_at = excluded.expires_at`)
      .run(key, value, Date.now(), expiresAt)
  }

  /** Deletes expired rows. Returns nothing; call it now and then (for example once a day). */
  prune(now: number): void {
    this.db.prepare('DELETE FROM enrichment_cache WHERE expires_at <= ?').run(now)
  }
}
