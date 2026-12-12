import type { Migration } from '../storage/index.js'

export const RENTCAST_NAMESPACE = 'rentcast'

export const rentcastMigrations: readonly Migration[] = [
  {
    version: 1,
    up: `
      -- One row for every request sent (or about to be sent) to RentCast. The row is written before
      -- the request goes out, so a crash or timeout still counts against the caps.
      CREATE TABLE rentcast_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        requested_at TEXT NOT NULL,
        requested_ms INTEGER NOT NULL,
        endpoint TEXT NOT NULL,
        query_key TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'ok', 'error')),
        http_status INTEGER,
        result_count INTEGER,
        note TEXT
      );
      CREATE INDEX rentcast_requests_time ON rentcast_requests (requested_ms);

      -- Last response for each normalized query.
      CREATE TABLE rentcast_cache (
        query_key TEXT PRIMARY KEY,
        endpoint TEXT NOT NULL,
        body TEXT NOT NULL,
        result_count INTEGER NOT NULL,
        total_count INTEGER,
        fetched_at TEXT NOT NULL,
        fetched_ms INTEGER NOT NULL,
        expires_ms INTEGER NOT NULL
      );
    `
  }
]
