import type { DatabaseSync } from 'node:sqlite'
import type { Storage } from '../storage/index.js'
import { RENTCAST_NAMESPACE, rentcastMigrations } from './migrations.js'

// The request ledger and the spend caps. RentCast never cuts a key off: past the free allowance
// every request is billed, so this ledger is the only brake.
//
// Both caps are rolling windows, because RentCast's billing month starts on the signup day, which
// the server does not know. A rolling 31-day window holds every billing period (no billing month
// is longer than 31 days), so no billing month can see more than the monthly cap. The daily cap is
// a rolling 24 hours. Every attempt counts, failed ones included.

export const MONTH_WINDOW_MS = 31 * 24 * 60 * 60 * 1000
export const DAY_WINDOW_MS = 24 * 60 * 60 * 1000

export interface Caps {
  monthlyCap: number
  dailyCap: number
}

export interface WindowUsage {
  used: number
  cap: number
  remaining: number
}

export interface BudgetStatus {
  /** Requests in the last 31 days, against the monthly cap. */
  monthly: WindowUsage
  /** Requests in the last 24 hours, against the daily cap. */
  daily: WindowUsage
  /** Set when no request may be sent now; the monthly cap wins when both are hit. */
  exhausted: 'monthly-cap' | 'daily-cap' | null
}

export interface LedgerRow {
  id: number
  requested_at: string
  endpoint: string
  query_key: string
  outcome: 'pending' | 'ok' | 'error'
  http_status: number | null
  result_count: number | null
  note: string | null
}

export interface WindowCounts {
  /** Every attempt, whatever its outcome. */
  total: number
  /** Attempts that got an HTTP 200. */
  http200: number
  /** Attempts never settled (the process stopped mid-request); RentCast may have billed them. */
  pending: number
}

/** Counts ledger rows in a time range. Only reads, so it also works on a read-only connection. */
export function countRequestsBetween(db: DatabaseSync, fromMs: number, toMs: number): WindowCounts {
  const row = db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(http_status = 200), 0) AS http200,
      COALESCE(SUM(outcome = 'pending'), 0) AS pending
      FROM rentcast_requests WHERE requested_ms >= ? AND requested_ms < ?`)
    .get(fromMs, toMs) as { total: number, http200: number, pending: number }
  return { total: Number(row.total), http200: Number(row.http200), pending: Number(row.pending) }
}

/** A cap that is not a finite, non-negative number counts as 0, so a bad value fails closed. */
export function safeCap(n: number): number {
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

export class RequestLedger {
  private readonly caps: Caps

  constructor(private readonly storage: Storage, caps: Caps) {
    this.caps = { monthlyCap: safeCap(caps.monthlyCap), dailyCap: safeCap(caps.dailyCap) }
    storage.migrate(RENTCAST_NAMESPACE, rentcastMigrations)
  }

  private countSince(sinceMs: number): number {
    const row = this.storage.db
      .prepare('SELECT COUNT(*) AS n FROM rentcast_requests WHERE requested_ms > ?')
      .get(sinceMs) as { n: number }
    return Number(row.n)
  }

  status(now: Date): BudgetStatus {
    const t = now.getTime()
    const usage = (used: number, cap: number): WindowUsage => ({ used, cap, remaining: Math.max(0, cap - used) })
    const monthly = usage(this.countSince(t - MONTH_WINDOW_MS), this.caps.monthlyCap)
    const daily = usage(this.countSince(t - DAY_WINDOW_MS), this.caps.dailyCap)
    const exhausted = monthly.remaining <= 0 ? 'monthly-cap' : daily.remaining <= 0 ? 'daily-cap' : null
    return { monthly, daily, exhausted }
  }

  /**
   * Checks both caps and, if there is room, writes a pending row in the same transaction. Returns
   * the row id to settle later, or the cap that refused. Call this before every real request.
   */
  reserve(now: Date, endpoint: string, queryKey: string): { id: number, status: BudgetStatus } | { id: null, status: BudgetStatus } {
    return this.storage.transaction(() => {
      const status = this.status(now)
      if (status.exhausted) return { id: null, status }
      const result = this.storage.db.prepare(`INSERT INTO rentcast_requests
        (requested_at, requested_ms, endpoint, query_key, outcome) VALUES (?, ?, ?, ?, 'pending')`)
        .run(now.toISOString(), now.getTime(), endpoint, queryKey)
      return { id: Number(result.lastInsertRowid), status: this.status(now) }
    })
  }

  settle(id: number, outcome: 'ok' | 'error', details: { httpStatus?: number, resultCount?: number, note?: string }): void {
    this.storage.db.prepare(`UPDATE rentcast_requests
      SET outcome = ?, http_status = ?, result_count = ?, note = ? WHERE id = ?`)
      .run(outcome, details.httpStatus ?? null, details.resultCount ?? null, details.note?.slice(0, 500) ?? null, id)
  }

  /** The most recent rows, newest first. */
  recent(limit = 20): LedgerRow[] {
    return this.storage.db
      .prepare(`SELECT id, requested_at, endpoint, query_key, outcome, http_status, result_count, note
        FROM rentcast_requests ORDER BY id DESC LIMIT ?`)
      .all(limit) as unknown as LedgerRow[]
  }

  /** Requests per UTC day since `since`, newest first, split by outcome. Days with none are left out. */
  dailyCounts(since: Date): { day: string, total: number, ok: number, error: number, pending: number }[] {
    const rows = this.storage.db.prepare(`SELECT substr(requested_at, 1, 10) AS day, COUNT(*) AS total,
        SUM(outcome = 'ok') AS ok, SUM(outcome = 'error') AS error, SUM(outcome = 'pending') AS pending
        FROM rentcast_requests WHERE requested_ms >= ? GROUP BY day ORDER BY day DESC`)
      .all(since.getTime()) as { day: string, total: number, ok: number, error: number, pending: number }[]
    return rows.map(r => ({ day: r.day, total: Number(r.total), ok: Number(r.ok), error: Number(r.error), pending: Number(r.pending) }))
  }

  /** Requests with `fromMs <= requested_ms < toMs`. */
  countBetween(fromMs: number, toMs: number): WindowCounts {
    return countRequestsBetween(this.storage.db, fromMs, toMs)
  }

  totalCount(): number {
    return this.countSince(-1)
  }
}
