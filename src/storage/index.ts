// SQLite storage shared by every part of the server: one file under DATA_DIR. Each feature owns
// its tables and registers its own numbered migrations under a namespace (for example
// 'rentcast'), so later packages add tables without touching this module.
//
// Uses node:sqlite (built into Node 22.13+), so there is no native module to compile.
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const DATABASE_FILE_NAME = 'homes.sqlite'

export interface Migration {
  /** 1, 2, 3 ... within its namespace. Never renumber or edit a released migration. */
  version: number
  /** SQL to run (may hold several statements), or a function for anything more involved. */
  up: string | ((db: DatabaseSync) => void)
}

export class StorageError extends Error {}

export class Storage {
  readonly db: DatabaseSync
  private closed = false

  private constructor(db: DatabaseSync) {
    this.db = db
    this.db.exec('PRAGMA foreign_keys = ON')
    this.db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      namespace TEXT NOT NULL,
      version INTEGER NOT NULL,
      applied_at TEXT NOT NULL,
      PRIMARY KEY (namespace, version)
    )`)
  }

  /** Opens (and creates) a database file. Parent directories are created as needed. */
  static openFile(file: string): Storage {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true })
    const db = new DatabaseSync(file)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA busy_timeout = 5000')
    return new Storage(db)
  }

  /** The server's database: `<dataDir>/homes.sqlite`. */
  static openInDataDir(dataDir: string): Storage {
    return Storage.openFile(path.join(dataDir, DATABASE_FILE_NAME))
  }

  /** A throwaway in-memory database, for tests. */
  static openInMemory(): Storage {
    return new Storage(new DatabaseSync(':memory:'))
  }

  /**
   * Applies, in order and each in its own transaction, the migrations of `namespace` that have not
   * run yet. Safe to call on every start.
   */
  migrate(namespace: string, migrations: readonly Migration[]): void {
    const sorted = [...migrations].sort((a, b) => a.version - b.version)
    sorted.forEach((m, i) => {
      if (!Number.isInteger(m.version) || m.version !== i + 1) {
        throw new StorageError(`${namespace}: migrations must be numbered 1, 2, 3 ... without gaps`)
      }
    })
    const applied = new Set(
      (this.db.prepare('SELECT version FROM schema_migrations WHERE namespace = ?')
        .all(namespace) as { version: number }[]).map(row => row.version)
    )
    for (const m of sorted) {
      if (applied.has(m.version)) continue
      this.transaction(() => {
        if (typeof m.up === 'string') this.db.exec(m.up)
        else m.up(this.db)
        this.db.prepare('INSERT INTO schema_migrations (namespace, version, applied_at) VALUES (?, ?, ?)')
          .run(namespace, m.version, new Date().toISOString())
      })
    }
  }

  /** Runs `fn` in a transaction (BEGIN IMMEDIATE), rolling back if it throws. Not re-entrant. */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // SQLite already rolled back (some errors end the transaction themselves).
      }
      throw error
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
