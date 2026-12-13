import type { Migration, Storage } from '../storage/index.js'

// The usage log behind /stats. It keeps daily totals only: no search is stored on its own, and
// nothing about who searched (no user, no IP, no location, no time of day). What it keeps:
//
// - per UTC day: searches by outcome (searched, refused, asked a question, or the listings service
//   did not answer at all), and listing fetches by where the listings came from;
// - per UTC day: how many free-text criteria (the user's own words, other_criteria) came up, as a
//   number only. The words themselves are never written anywhere;
// - per UTC day: how often each known criterion the server could not measure came up ("within
//   1 mi of a park", "quiet street"), as its label. These labels are built by the server from a
//   fixed list, not typed by the user; they are still normalized (numbers masked, cut short).
//
// The page shows a label once it has come up in at least MIN_LABEL_SEARCHES searches.

export const USAGE_NAMESPACE = 'usage'

export const usageMigrations: readonly Migration[] = [
  {
    version: 1,
    up: `
      CREATE TABLE usage_daily (
        day TEXT PRIMARY KEY,
        searches INTEGER NOT NULL DEFAULT 0,
        searches_ok INTEGER NOT NULL DEFAULT 0,
        searches_refused INTEGER NOT NULL DEFAULT 0,
        searches_clarify INTEGER NOT NULL DEFAULT 0,
        fetch_live INTEGER NOT NULL DEFAULT 0,
        fetch_cache INTEGER NOT NULL DEFAULT 0,
        fetch_stale INTEGER NOT NULL DEFAULT 0,
        fetch_fixture INTEGER NOT NULL DEFAULT 0,
        fetch_none INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE usage_unverified (
        day TEXT NOT NULL,
        label TEXT NOT NULL,
        free_text INTEGER NOT NULL,
        searches INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, label, free_text)
      );
    `
  },
  {
    // Version 1 stored the user's own words (free-text criteria) in usage_unverified. Delete them,
    // keep only their daily count, and drop the free_text column so they cannot be written again.
    // secure_delete overwrites the freed pages so the words do not linger in the file.
    version: 2,
    up: (db) => {
      const previous = (db.prepare('PRAGMA secure_delete').get() as { secure_delete: number }).secure_delete
      db.exec('PRAGMA secure_delete = ON')
      try {
        db.exec(`
          ALTER TABLE usage_daily ADD COLUMN free_text_criteria INTEGER NOT NULL DEFAULT 0;
          UPDATE usage_daily SET free_text_criteria = COALESCE(
            (SELECT SUM(u.searches) FROM usage_unverified u WHERE u.day = usage_daily.day AND u.free_text = 1), 0);
          CREATE TABLE usage_unverified_known (
            day TEXT NOT NULL,
            label TEXT NOT NULL,
            searches INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (day, label)
          );
          INSERT INTO usage_unverified_known (day, label, searches)
            SELECT day, label, searches FROM usage_unverified WHERE free_text = 0;
          DELETE FROM usage_unverified;
          DROP TABLE usage_unverified;
          ALTER TABLE usage_unverified_known RENAME TO usage_unverified;
        `)
      } finally {
        db.exec(`PRAGMA secure_delete = ${Number(previous) ? 'ON' : 'OFF'}`)
      }
    }
  },
  {
    // Requests to /mcp refused by the rate limit (src/rateLimit.ts), a number per day only.
    version: 3,
    up: 'ALTER TABLE usage_daily ADD COLUMN rate_limited INTEGER NOT NULL DEFAULT 0;'
  },
  {
    // Searches where every listings request failed (status "listings_unavailable"). Until this
    // version they were counted under searches_ok; those past counts stay there.
    version: 4,
    up: 'ALTER TABLE usage_daily ADD COLUMN searches_unavailable INTEGER NOT NULL DEFAULT 0;'
  }
]

/** A label is shown on /stats only after this many searches have used it. */
export const MIN_LABEL_SEARCHES = 2
export const MAX_LABEL_LENGTH = 60

export type SearchOutcome = 'ok' | 'refused' | 'needs_clarification' | 'listings_unavailable'
export type FetchSource = 'live' | 'cache' | 'stale-cache' | 'fixture' | 'none'

export interface UnverifiedUse {
  label: string
  /**
   * True for the user's own words (other_criteria): only counted, never stored. False for a known
   * criterion the server could not check: its label is stored.
   */
  freeText: boolean
}

export interface SearchUsage {
  outcome: SearchOutcome
  /** One entry per listing query the search made (none for refused searches). */
  fetches: readonly FetchSource[]
  unverified: readonly UnverifiedUse[]
}

export interface DayUsage {
  day: string
  searches: number
  ok: number
  refused: number
  clarify: number
  /** Searches where the listings service answered no request, so nothing was searched. */
  unavailable: number
  /** Free-text criteria (the user's own words) that came up; the words are not kept. */
  freeTextCriteria: number
  fetches: Record<FetchSource, number>
}

export interface UnverifiedCount {
  label: string
  searches: number
}

/** UTC calendar day, YYYY-MM-DD. */
export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

/**
 * Lowercases, trims and shortens a criterion label, and masks what could identify someone:
 * email addresses, URLs, and runs of digits (house numbers, phone numbers, ZIP codes).
 * Returns null when nothing useful is left.
 */
export function normalizeLabel(raw: string): string | null {
  let s = raw.toLowerCase().normalize('NFKC')
  s = s.replace(/\S+@\S+/g, '[email]')
  s = s.replace(/\b(?:https?:\/\/|www\.)\S+/g, '[link]')
  s = s.replace(/\d[\d\s().,/-]*\d|\d/g, '#')
  s = s.replace(/[\p{C}]/gu, ' ').replace(/\s+/g, ' ').trim()
  if (s.length > MAX_LABEL_LENGTH) s = `${s.slice(0, MAX_LABEL_LENGTH - 1).trimEnd()}…`
  return /[\p{L}]/u.test(s) ? s : null
}

const FETCH_COLUMN: Record<FetchSource, string> = {
  'live': 'fetch_live',
  'cache': 'fetch_cache',
  'stale-cache': 'fetch_stale',
  'fixture': 'fetch_fixture',
  'none': 'fetch_none'
}

const OUTCOME_COLUMN: Record<SearchOutcome, string> = {
  ok: 'searches_ok',
  refused: 'searches_refused',
  needs_clarification: 'searches_clarify',
  listings_unavailable: 'searches_unavailable'
}

/** How long refusals by the /mcp rate limit wait in memory before one write adds them up. */
export const RATE_LIMITED_FLUSH_MS = 5_000

export class UsageLog {
  // Refusals by the /mcp rate limit not yet written: a flood must not cost a write per request.
  private pendingRateLimited = 0
  private flushTimer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly storage: Storage, private readonly now: () => Date = () => new Date()) {
    storage.migrate(USAGE_NAMESPACE, usageMigrations)
  }

  /** Adds one search to today's totals. Never throws: usage counting must not break a search. */
  record(usage: SearchUsage): void {
    try {
      this.storage.transaction(() => this.write(usage))
    } catch (error) {
      console.error('[usage] could not record a search', error instanceof Error ? error.message : error)
    }
  }

  /**
   * Counts one request refused by the /mcp rate limit. Kept in memory and written at most once
   * every RATE_LIMITED_FLUSH_MS (and on close). Never throws.
   */
  recordRateLimited(): void {
    this.pendingRateLimited++
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => this.flushRateLimited(), RATE_LIMITED_FLUSH_MS)
    this.flushTimer.unref()
  }

  /** Writes the refusals counted since the last write to today's total, in one statement. */
  flushRateLimited(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = undefined
    const n = this.pendingRateLimited
    if (n === 0) return
    this.pendingRateLimited = 0
    try {
      this.storage.db.prepare(`INSERT INTO usage_daily (day, rate_limited) VALUES (?, ?)
        ON CONFLICT (day) DO UPDATE SET rate_limited = rate_limited + excluded.rate_limited`).run(utcDay(this.now()), n)
    } catch (error) {
      console.error('[usage] could not record rate-limited requests', error instanceof Error ? error.message : error)
    }
  }

  private write(usage: SearchUsage): void {
    const day = utcDay(this.now())
    const db = this.storage.db
    db.prepare('INSERT INTO usage_daily (day) VALUES (?) ON CONFLICT (day) DO NOTHING').run(day)
    const fetchCounts = new Map<FetchSource, number>()
    for (const f of usage.fetches) fetchCounts.set(f, (fetchCounts.get(f) ?? 0) + 1)
    const sets = ['searches = searches + 1', `${OUTCOME_COLUMN[usage.outcome]} = ${OUTCOME_COLUMN[usage.outcome]} + 1`]
    const params: number[] = []
    // The user's own words are counted, never stored.
    const freeText = usage.unverified.filter(u => u.freeText).length
    if (freeText > 0) {
      sets.push('free_text_criteria = free_text_criteria + ?')
      params.push(freeText)
    }
    for (const [source, n] of fetchCounts) {
      sets.push(`${FETCH_COLUMN[source]} = ${FETCH_COLUMN[source]} + ?`)
      params.push(n)
    }
    db.prepare(`UPDATE usage_daily SET ${sets.join(', ')} WHERE day = ?`).run(...params, day)

    // Known criteria only. Each label counts once per search, however often the search repeats it.
    const seen = new Set<string>()
    for (const u of usage.unverified) {
      if (u.freeText) continue
      const label = normalizeLabel(u.label)
      if (!label || seen.has(label)) continue
      seen.add(label)
      db.prepare(`INSERT INTO usage_unverified (day, label, searches) VALUES (?, ?, 1)
        ON CONFLICT (day, label) DO UPDATE SET searches = searches + 1`)
        .run(day, label)
    }
  }

  /** Daily totals from `sinceDay` (inclusive, YYYY-MM-DD), newest first. Days with no searches are left out. */
  days(sinceDay: string): DayUsage[] {
    const rows = this.storage.db.prepare(`SELECT * FROM usage_daily WHERE day >= ? AND searches > 0 ORDER BY day DESC`)
      .all(sinceDay) as Record<string, number | string>[]
    return rows.map(r => ({
      day: String(r.day),
      searches: Number(r.searches),
      ok: Number(r.searches_ok),
      refused: Number(r.searches_refused),
      clarify: Number(r.searches_clarify),
      unavailable: Number(r.searches_unavailable),
      freeTextCriteria: Number(r.free_text_criteria),
      fetches: {
        'live': Number(r.fetch_live),
        'cache': Number(r.fetch_cache),
        'stale-cache': Number(r.fetch_stale),
        'fixture': Number(r.fetch_fixture),
        'none': Number(r.fetch_none)
      }
    }))
  }

  /** Requests refused by the /mcp rate limit per day from `sinceDay` (inclusive); days with none are left out. */
  rateLimitedDays(sinceDay: string): Map<string, number> {
    const rows = this.storage.db.prepare('SELECT day, rate_limited AS n FROM usage_daily WHERE day >= ? AND rate_limited > 0')
      .all(sinceDay) as { day: string, n: number }[]
    const days = new Map(rows.map(r => [String(r.day), Number(r.n)]))
    // Not yet written: counted for today, so the monitor is never behind.
    const today = utcDay(this.now())
    if (this.pendingRateLimited > 0 && today >= sinceDay) days.set(today, (days.get(today) ?? 0) + this.pendingRateLimited)
    return days
  }

  /** The most common unverified known criteria since `sinceDay`, each used in at least `minSearches` searches. */
  topUnverified(sinceDay: string, limit = 15, minSearches = MIN_LABEL_SEARCHES): UnverifiedCount[] {
    const rows = this.storage.db.prepare(`SELECT label, SUM(searches) AS n FROM usage_unverified
        WHERE day >= ? GROUP BY label HAVING n >= ? ORDER BY n DESC, label ASC LIMIT ?`)
      .all(sinceDay, minSearches, limit) as { label: string, n: number }[]
    return rows.map(r => ({ label: r.label, searches: Number(r.n) }))
  }
}
