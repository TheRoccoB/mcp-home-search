import type { DatabaseSync } from 'node:sqlite'
import type { Storage } from '../storage/index.js'
import { safeCap } from '../rentcast/ledger.js'
import { PHOTOS_NAMESPACE, photosMigrations } from './migrations.js'

// The Serper request ledger and its caps, like the RentCast one: a row is reserved before every
// search is sent and settled after. Serper's free allowance is a one-off number of credits, so
// besides a rolling 24-hour cap there is an all-time cap. Every attempt counts, failed ones too.

export const PHOTO_DAY_WINDOW_MS = 24 * 60 * 60 * 1000

export interface PhotoCaps {
  dailyCap: number
  totalCap: number
}

export interface PhotoBudget {
  daily: { used: number, cap: number }
  total: { used: number, cap: number }
  /** Set when no search may be sent now; the total cap wins when both are hit. */
  exhausted: 'total-cap' | 'daily-cap' | null
}

export type PhotoOutcome = 'found' | 'none' | 'error'

/** Serper searches sent after `sinceMs` (exclusive). Only reads, so it works on a read-only connection. */
export function countPhotoRequestsSince(db: DatabaseSync, sinceMs: number): number {
  const row = db.prepare('SELECT COUNT(*) AS n FROM photo_requests WHERE requested_ms > ?').get(sinceMs) as { n: number }
  return Number(row.n)
}

/** Budget for the given caps at `now`. Used by the ledger and by `pnpm usage`. */
export function photoBudget(db: DatabaseSync, caps: PhotoCaps, now: Date): PhotoBudget {
  const dailyCap = safeCap(caps.dailyCap)
  const totalCap = safeCap(caps.totalCap)
  const daily = { used: countPhotoRequestsSince(db, now.getTime() - PHOTO_DAY_WINDOW_MS), cap: dailyCap }
  const total = { used: countPhotoRequestsSince(db, -1), cap: totalCap }
  const exhausted = total.used >= totalCap ? 'total-cap' : daily.used >= dailyCap ? 'daily-cap' : null
  return { daily, total, exhausted }
}

export class PhotoLedger {
  private readonly caps: PhotoCaps

  constructor(private readonly storage: Storage, caps: PhotoCaps) {
    this.caps = { dailyCap: safeCap(caps.dailyCap), totalCap: safeCap(caps.totalCap) }
    storage.migrate(PHOTOS_NAMESPACE, photosMigrations)
  }

  status(now: Date): PhotoBudget {
    return photoBudget(this.storage.db, this.caps, now)
  }

  /** Checks both caps and, if there is room, writes a pending row in the same transaction. */
  reserve(now: Date, listingId: string): number | null {
    return this.storage.transaction(() => {
      if (this.status(now).exhausted) return null
      const result = this.storage.db.prepare(`INSERT INTO photo_requests (requested_at, requested_ms, listing_id, outcome)
        VALUES (?, ?, ?, 'pending')`).run(now.toISOString(), now.getTime(), listingId)
      return Number(result.lastInsertRowid)
    })
  }

  settle(id: number, outcome: PhotoOutcome, details: { httpStatus?: number, note?: string } = {}): void {
    this.storage.db.prepare('UPDATE photo_requests SET outcome = ?, http_status = ?, note = ? WHERE id = ?')
      .run(outcome, details.httpStatus ?? null, details.note?.slice(0, 500) ?? null, id)
  }
}

/** The photo part of `pnpm usage`: searches sent to Serper against the caps in this shell's settings. */
export function formatPhotoUsage(budget: PhotoBudget, enabled: boolean): string {
  const state = budget.exhausted === null ? 'searches allowed' : `BLOCKED by the ${budget.exhausted === 'total-cap' ? 'all-time' : 'daily'} cap`
  return [
    `Home photo searches (Serper.dev), from the local ledger: ${enabled ? state : 'HOME_PHOTOS_ENABLED is off'}`,
    `  last 24 hours  ${budget.daily.used} / ${budget.daily.cap}   (HOME_PHOTOS_DAILY_CAP)`,
    `  all time       ${budget.total.used} / ${budget.total.cap}   (HOME_PHOTOS_TOTAL_CAP)`,
    '  Every attempt counts, failed ones too. Serper\'s dashboard is the authority.'
  ].join('\n')
}
