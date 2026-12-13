import type { Migration } from '../storage/index.js'

export const PHOTOS_NAMESPACE = 'photos'

export const photosMigrations: readonly Migration[] = [
  {
    version: 1,
    up: `
      -- One row for every search sent (or about to be sent) to Serper. Written before the request
      -- goes out, so a crash or timeout still counts against the caps.
      CREATE TABLE photo_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        requested_at TEXT NOT NULL,
        requested_ms INTEGER NOT NULL,
        listing_id TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'found', 'none', 'error')),
        http_status INTEGER,
        note TEXT
      );
      CREATE INDEX photo_requests_time ON photo_requests (requested_ms);

      -- What a lookup found for each listing: a thumbnail ("found"), or nothing that passed the
      -- address check ("none", retried after a while). Failed lookups store nothing.
      CREATE TABLE home_photos (
        listing_id TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('found', 'none')),
        content_type TEXT,
        bytes BLOB,
        source TEXT,
        fetched_at TEXT NOT NULL,
        fetched_ms INTEGER NOT NULL
      );
    `
  },
  {
    version: 2,
    up: `
      -- A failed lookup holds its home back for a day; this finds that home's recent requests.
      CREATE INDEX photo_requests_listing ON photo_requests (listing_id, requested_ms);
    `
  }
]
