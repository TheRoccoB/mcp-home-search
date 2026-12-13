import type { DatabaseSync } from 'node:sqlite'
import { photoBudget } from '../photos/ledger.js'
import type { BudgetStatus, RequestLedger } from '../rentcast/index.js'
import { DAY_WINDOW_MS, MONTH_WINDOW_MS } from '../rentcast/ledger.js'
import { utcDay, type UsageLog } from './usage.js'

// The usage monitor: every limited service's use against its cap, the latest outbound requests and
// searches per day, as one snapshot for the page, its JSON twin and the alert check.
//
// Everything here only reads. The ledgers belong to their services (src/rentcast/, src/photos/);
// counts come from their own status functions, so the page shows exactly what the caps enforce.
// What is never shown: query keys (they hold places), listing ids (they hold addresses), raw error
// notes (they can echo a request), emails, IP addresses.

export const MONITOR_DAYS = 14
export const RECENT_LIMIT = 20
export const REFRESH_SECONDS = 60
/** Share of a cap at which a limit is shown as a warning (and an alert goes out). */
export const WARNING_SHARE = 0.8

export type LimitState = 'off' | 'ok' | 'warning' | 'reached'
export type LimitWindow = 'rolling' | 'all-time' | 'utc-day'

export interface LimitView {
  /** Stable id, used by alerts: `<service>-<window>`. */
  id: string
  service: 'rentcast' | 'photos' | 'mail'
  /** "RentCast listings", "Home photo lookups", "Login-code mail". */
  label: string
  /** "last 24 hours", "last 31 days", "all time", "today (UTC)". */
  windowLabel: string
  window: LimitWindow
  /** Length of a rolling window in ms; null otherwise. */
  windowMs: number | null
  used: number
  cap: number
  /** used / cap (can pass 1); null when the cap is 0. */
  share: number | null
  state: LimitState
  /** Why the limit is off, when it is. */
  offReason: string | null
  /**
   * Rolling windows: ms until the oldest counted request leaves the window (null when none counted
   * or unknown). UTC-day windows: ms until midnight UTC. All-time: null.
   */
  freesInMs: number | null
  /** The setting that holds the cap. */
  setting: string
  /** What users see while the limit is reached. */
  whenReached: string
}

export interface RecentRequest {
  at: string
  service: 'RentCast' | 'Home photos'
  /** What was asked, with nothing identifying: "for-sale listings", "image search". */
  what: string
  outcome: 'ok' | 'failed' | 'pending'
  httpStatus: number | null
  /** Short, fixed wording: "timeout", "12 listings", "photo found". Never a raw error message. */
  note: string
}

export interface MonitorSnapshot {
  generatedAt: string
  commit: string | null
  dataMode: 'fixtures' | 'live'
  refreshSeconds: number
  /** Worst state across the limits that are on. */
  overall: 'ok' | 'warning' | 'reached'
  limits: LimitView[]
  /**
   * The places file the map criteria read (live mode only; null in fixtures mode). It sends no
   * requests and has no cap: this states what it covers and how old it is.
   */
  mapData: MapDataView | null
  recent: RecentRequest[]
  /** Oldest first, one entry per UTC day, days without searches included. */
  searchesPerDay: { day: string, searches: number, listingsUnavailable: number, rateLimited: number }[]
  alerts: { configured: boolean }
}

/** What the places file covers, from its meta table. */
export interface MapDataInfo {
  /** Plain name of the area the map data covers, such as "California"; null when unknown. */
  coverage: string | null
  /** Date of the OpenStreetMap data (YYYY-MM-DD), or null when unknown. */
  dataDate: string | null
  /** True when the nationwide school lists are in the file. */
  schoolsNationwide: boolean
}

export type MapDataView = ({ installed: true } & MapDataInfo) | { installed: false }

/** The mail counter of the login code (`MailBudget.snapshot()`), read only. */
export interface MailCounter {
  snapshot(): { sent: number, cap: number }
}

export interface MonitorSources {
  dataMode: 'fixtures' | 'live'
  rentcastEnabled: boolean
  usage?: UsageLog
  ledger?: RequestLedger
  /** The server's SQLite database (live mode), for photo counts, timings and recent requests. */
  db?: DatabaseSync
  /** Home photo settings, for its caps. */
  photos?: { enabled: boolean, dailyCap: number, totalCap: number }
  /** Present only while login is on. */
  mail?: MailCounter
  commit?: string
  alertsConfigured?: boolean
  /** Live mode: the places file's facts, or null when no usable file is installed. Unset in fixtures mode. */
  mapData?: MapDataInfo | null
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', name) !== undefined
}

/** Ms until the oldest row counted in a rolling window leaves it, or null when none is counted. */
function oldestLeavesIn(db: DatabaseSync | undefined, table: string, windowMs: number, now: number): number | null {
  if (!db || !hasTable(db, table)) return null
  // Same bound as the ledgers' counts: requested_ms > now - window.
  const row = db.prepare(`SELECT MIN(requested_ms) AS t FROM ${table} WHERE requested_ms > ?`).get(now - windowMs) as { t: number | null }
  return row.t === null ? null : Math.max(0, Number(row.t) + windowMs - now)
}

function stateOf(used: number, cap: number, off: boolean): { state: LimitState, share: number | null } {
  const share = cap > 0 ? used / cap : null
  if (off) return { state: 'off', share }
  if (cap <= 0 || used >= cap) return { state: 'reached', share }
  return { state: share !== null && share >= WARNING_SHARE ? 'warning' : 'ok', share }
}

const RENTCAST_REACHED = 'Searches show cached listings only. A place with nothing cached returns no homes, and the '
  + 'answer says the listing service\'s request cap is used up.'
const PHOTOS_REACHED = 'Homes show a placeholder instead of a photo. Searches are not affected.'
const MAIL_REACHED = 'Login codes are no longer sent, so people who are not signed in yet cannot sign in until '
  + 'midnight UTC. People already signed in are not affected.'

export function collectLimits(sources: MonitorSources, now: Date = new Date()): LimitView[] {
  const t = now.getTime()
  const limits: LimitView[] = []
  const budget: BudgetStatus | null = sources.ledger ? sources.ledger.status(now) : null
  const rentcastOff = sources.dataMode === 'fixtures'
    ? 'Off in fixtures mode: listings come from files, no request is ever sent.'
    : !sources.rentcastEnabled ? 'Live requests are turned off (RENTCAST_ENABLED=false).' : null
  for (const [win, windowMs, windowLabel, setting] of [
    ['daily', DAY_WINDOW_MS, 'last 24 hours', 'RENTCAST_DAILY_CAP'],
    ['monthly', MONTH_WINDOW_MS, 'last 31 days', 'RENTCAST_MONTHLY_CAP']
  ] as const) {
    const usage = budget?.[win] ?? { used: 0, cap: 0 }
    limits.push({
      id: `rentcast-${win}`,
      service: 'rentcast',
      label: 'RentCast listings',
      windowLabel,
      window: 'rolling',
      windowMs,
      used: usage.used,
      cap: usage.cap,
      ...stateOf(usage.used, usage.cap, rentcastOff !== null || !budget),
      offReason: rentcastOff ?? (budget ? null : 'No request ledger.'),
      freesInMs: oldestLeavesIn(sources.db, 'rentcast_requests', windowMs, t),
      setting,
      whenReached: RENTCAST_REACHED
    })
  }

  if (sources.photos) {
    const db = sources.db && hasTable(sources.db, 'photo_requests') ? sources.db : undefined
    const pb = db
      ? photoBudget(db, sources.photos, now)
      : { daily: { used: 0, cap: sources.photos.dailyCap }, total: { used: 0, cap: sources.photos.totalCap } }
    const off = !sources.photos.enabled ? 'Turned off (HOME_PHOTOS_ENABLED=false).' : !db ? 'No request ledger.' : null
    limits.push({
      id: 'photos-daily',
      service: 'photos',
      label: 'Home photo lookups',
      windowLabel: 'last 24 hours',
      window: 'rolling',
      windowMs: DAY_WINDOW_MS,
      used: pb.daily.used,
      cap: pb.daily.cap,
      ...stateOf(pb.daily.used, pb.daily.cap, off !== null),
      offReason: off,
      freesInMs: oldestLeavesIn(db, 'photo_requests', DAY_WINDOW_MS, t),
      setting: 'HOME_PHOTOS_DAILY_CAP',
      whenReached: PHOTOS_REACHED
    }, {
      id: 'photos-total',
      service: 'photos',
      label: 'Home photo lookups',
      windowLabel: 'all time',
      window: 'all-time',
      windowMs: null,
      used: pb.total.used,
      cap: pb.total.cap,
      ...stateOf(pb.total.used, pb.total.cap, off !== null),
      offReason: off,
      freesInMs: null,
      setting: 'HOME_PHOTOS_TOTAL_CAP',
      whenReached: `${PHOTOS_REACHED} This cap never resets by itself.`
    })
  }

  if (sources.mail) {
    const { sent, cap } = sources.mail.snapshot()
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
    limits.push({
      id: 'mail-daily',
      service: 'mail',
      label: 'Login-code mail',
      windowLabel: 'today (UTC)',
      window: 'utc-day',
      windowMs: null,
      used: sent,
      cap,
      ...stateOf(sent, cap, false),
      offReason: null,
      freesInMs: midnight - t,
      setting: 'MAIL_DAILY_CAP',
      whenReached: MAIL_REACHED
    })
  }
  return limits
}

const RENTCAST_WHAT: Record<string, string> = {
  '/v1/listings/sale': 'for-sale listings',
  '/v1/listings/rental/long-term': 'rental listings'
}

/** A short, fixed description of a failure. The raw note is matched, never shown. */
function failureNote(note: string | null, httpStatus: number | null): string {
  const n = note ?? ''
  if (/timeout/i.test(n)) return 'timeout'
  if (/abort/i.test(n)) return 'aborted'
  if (/unexpected shape/i.test(n)) return 'unexpected response'
  if (/^thumbnail:/.test(n)) return 'thumbnail download failed'
  if (httpStatus !== null && httpStatus !== 200) return `HTTP ${httpStatus}`
  return 'network error'
}

const PENDING_STALE_MS = 2 * 60 * 1000

interface RentcastRow {
  requested_ms: number
  endpoint: string
  outcome: string
  http_status: number | null
  result_count: number | null
  note: string | null
}

interface PhotoRow {
  requested_ms: number
  outcome: string
  http_status: number | null
  note: string | null
}

function recentRequests(db: DatabaseSync | undefined, now: number, limit: number): RecentRequest[] {
  if (!db) return []
  const rows: (RecentRequest & { ms: number })[] = []
  const pendingNote = (ms: number) => (now - ms > PENDING_STALE_MS ? 'never answered (counted)' : 'in progress')
  if (hasTable(db, 'rentcast_requests')) {
    const rs = db.prepare(`SELECT requested_ms, endpoint, outcome, http_status, result_count, note FROM rentcast_requests
      ORDER BY requested_ms DESC, id DESC LIMIT ?`).all(limit) as unknown as RentcastRow[]
    for (const r of rs) {
      const ms = Number(r.requested_ms)
      const outcome = r.outcome === 'ok' ? 'ok' : r.outcome === 'pending' ? 'pending' : 'failed'
      rows.push({
        ms,
        at: new Date(ms).toISOString(),
        service: 'RentCast',
        what: RENTCAST_WHAT[r.endpoint] ?? 'listings',
        outcome,
        httpStatus: r.http_status === null ? null : Number(r.http_status),
        note: outcome === 'ok'
          ? `${Number(r.result_count ?? 0)} listings`
          : outcome === 'pending' ? pendingNote(ms) : failureNote(r.note, r.http_status === null ? null : Number(r.http_status))
      })
    }
  }
  if (hasTable(db, 'photo_requests')) {
    const ps = db.prepare(`SELECT requested_ms, outcome, http_status, note FROM photo_requests
      ORDER BY requested_ms DESC, id DESC LIMIT ?`).all(limit) as unknown as PhotoRow[]
    for (const r of ps) {
      const ms = Number(r.requested_ms)
      const outcome = r.outcome === 'found' || r.outcome === 'none' ? 'ok' : r.outcome === 'pending' ? 'pending' : 'failed'
      const status = r.http_status === null ? null : Number(r.http_status)
      rows.push({
        ms,
        at: new Date(ms).toISOString(),
        service: 'Home photos',
        what: 'image search',
        outcome,
        httpStatus: status,
        note: r.outcome === 'found'
          ? 'photo found'
          : r.outcome === 'none' ? 'no matching photo' : outcome === 'pending' ? pendingNote(ms) : failureNote(r.note, status)
      })
    }
  }
  return rows.sort((a, b) => b.ms - a.ms).slice(0, limit).map(({ ms: _ms, ...rest }) => rest)
}

function mapData(sources: MonitorSources): MonitorSnapshot['mapData'] {
  if (sources.dataMode !== 'live' || sources.mapData === undefined) return null
  return sources.mapData === null ? { installed: false } : { installed: true, ...sources.mapData }
}

function searchesPerDay(usage: UsageLog | undefined, now: Date): MonitorSnapshot['searchesPerDay'] {
  const days: string[] = []
  for (let i = MONITOR_DAYS - 1; i >= 0; i--) days.push(utcDay(new Date(now.getTime() - i * DAY_WINDOW_MS)))
  const counts = new Map((usage ? usage.days(days[0]!) : []).map(d => [d.day, d]))
  const limited = usage ? usage.rateLimitedDays(days[0]!) : new Map<string, number>()
  return days.map(day => ({
    day,
    searches: counts.get(day)?.searches ?? 0,
    listingsUnavailable: counts.get(day)?.unavailable ?? 0,
    rateLimited: limited.get(day) ?? 0
  }))
}

export function collectMonitor(sources: MonitorSources, now: Date = new Date()): MonitorSnapshot {
  const limits = collectLimits(sources, now)
  const on = limits.filter(l => l.state !== 'off')
  const overall = on.some(l => l.state === 'reached') ? 'reached' : on.some(l => l.state === 'warning') ? 'warning' : 'ok'
  return {
    generatedAt: now.toISOString(),
    commit: sources.commit ?? null,
    dataMode: sources.dataMode,
    refreshSeconds: REFRESH_SECONDS,
    overall,
    limits,
    mapData: mapData(sources),
    recent: recentRequests(sources.db, now.getTime(), RECENT_LIMIT),
    searchesPerDay: searchesPerDay(sources.usage, now),
    alerts: { configured: sources.alertsConfigured === true }
  }
}

/** "under a minute", "42 min", "5 h 3 min", "3 d 4 h". */
export function formatDuration(ms: number): string {
  const min = Math.floor(ms / 60_000)
  if (min < 1) return 'under a minute'
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  if (h < 24) return min % 60 ? `${h} h ${min % 60} min` : `${h} h`
  const d = Math.floor(h / 24)
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`
}
