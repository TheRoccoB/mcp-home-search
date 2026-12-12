import type { Migration, Storage } from '../storage/index.js'

// The usage log behind /stats. It keeps daily totals only: no search is stored on its own, and
// nothing about who searched (no user, no IP, no location, no time of day). What it keeps:
//
// - per UTC day: searches by outcome, and listing fetches by where the listings came from;
// - per UTC day: how often each unverified criterion came up, as a short normalized label.
//
// Unverified criteria include the user's own words ("updated kitchen"), so labels are cut short,
// anything that looks like an email address, a URL or a number is masked, and the stats page only
// shows a label once it has come up in at least MIN_LABEL_SEARCHES searches.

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
  }
]

/** A label is shown on /stats only after this many searches have used it. */
export const MIN_LABEL_SEARCHES = 2
export const MAX_LABEL_LENGTH = 60

export type SearchOutcome = 'ok' | 'refused' | 'needs_clarification'
export type FetchSource = 'live' | 'cache' | 'stale-cache' | 'fixture' | 'none'

export interface UnverifiedUse {
  label: string
  /** True for the user's own words (other_criteria); false for a known criterion we could not check. */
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
  fetches: Record<FetchSource, number>
}

export interface UnverifiedCount {
  label: string
  freeText: boolean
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
  needs_clarification: 'searches_clarify'
}

export class UsageLog {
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

  private write(usage: SearchUsage): void {
    const day = utcDay(this.now())
    const db = this.storage.db
    db.prepare('INSERT INTO usage_daily (day) VALUES (?) ON CONFLICT (day) DO NOTHING').run(day)
    const fetchCounts = new Map<FetchSource, number>()
    for (const f of usage.fetches) fetchCounts.set(f, (fetchCounts.get(f) ?? 0) + 1)
    const sets = ['searches = searches + 1', `${OUTCOME_COLUMN[usage.outcome]} = ${OUTCOME_COLUMN[usage.outcome]} + 1`]
    const params: number[] = []
    for (const [source, n] of fetchCounts) {
      sets.push(`${FETCH_COLUMN[source]} = ${FETCH_COLUMN[source]} + ?`)
      params.push(n)
    }
    db.prepare(`UPDATE usage_daily SET ${sets.join(', ')} WHERE day = ?`).run(...params, day)

    // Each label counts once per search, however often the search repeats it.
    const seen = new Set<string>()
    for (const u of usage.unverified) {
      const label = normalizeLabel(u.label)
      if (!label) continue
      const key = `${u.freeText ? 1 : 0}|${label}`
      if (seen.has(key)) continue
      seen.add(key)
      db.prepare(`INSERT INTO usage_unverified (day, label, free_text, searches) VALUES (?, ?, ?, 1)
        ON CONFLICT (day, label, free_text) DO UPDATE SET searches = searches + 1`)
        .run(day, label, u.freeText ? 1 : 0)
    }
  }

  /** Daily totals from `sinceDay` (inclusive, YYYY-MM-DD), newest first. Days with no searches are left out. */
  days(sinceDay: string): DayUsage[] {
    const rows = this.storage.db.prepare(`SELECT * FROM usage_daily WHERE day >= ? ORDER BY day DESC`)
      .all(sinceDay) as Record<string, number | string>[]
    return rows.map(r => ({
      day: String(r.day),
      searches: Number(r.searches),
      ok: Number(r.searches_ok),
      refused: Number(r.searches_refused),
      clarify: Number(r.searches_clarify),
      fetches: {
        'live': Number(r.fetch_live),
        'cache': Number(r.fetch_cache),
        'stale-cache': Number(r.fetch_stale),
        'fixture': Number(r.fetch_fixture),
        'none': Number(r.fetch_none)
      }
    }))
  }

  /** The most common unverified criteria since `sinceDay`, each used in at least `minSearches` searches. */
  topUnverified(sinceDay: string, limit = 15, minSearches = MIN_LABEL_SEARCHES): UnverifiedCount[] {
    const rows = this.storage.db.prepare(`SELECT label, free_text, SUM(searches) AS n FROM usage_unverified
        WHERE day >= ? GROUP BY label, free_text HAVING n >= ? ORDER BY n DESC, label ASC LIMIT ?`)
      .all(sinceDay, minSearches, limit) as { label: string, free_text: number, n: number }[]
    return rows.map(r => ({ label: r.label, freeText: Number(r.free_text) === 1, searches: Number(r.n) }))
  }
}
