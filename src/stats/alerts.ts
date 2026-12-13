import type { Migration, Storage } from '../storage/index.js'
import { utcDay } from './usage.js'
import type { LimitView } from './monitor.js'

// Usage alerts, off unless ALERT_WEBHOOK_URL is set: a check on a timer posts one message to a
// Slack-style incoming webhook when a limit reaches 80% of its cap and one when it reaches 100%,
// at most once per threshold per window (24 hours, 31 days, the UTC day; once ever for an all-time
// cap). What was sent is kept in SQLite, so a restart does not send it again.
//
// It runs on its own timer and only reads the ledgers, so a slow or failing webhook can never hold
// up or fail a search. A failed send is logged (no URL, no body) and tried again on the next check.
// Messages hold only the service, window, counts and what users see: no personal data.

export const ALERTS_NAMESPACE = 'monitor-alerts'
export const ALERT_INTERVAL_MS = 60 * 1000
export const ALERT_TIMEOUT_MS = 5000

export const alertMigrations: readonly Migration[] = [
  {
    version: 1,
    up: `
      -- The last alert sent for each limit and threshold (80 or 100).
      CREATE TABLE monitor_alerts (
        limit_id TEXT NOT NULL,
        threshold INTEGER NOT NULL,
        sent_ms INTEGER NOT NULL,
        PRIMARY KEY (limit_id, threshold)
      );
    `
  }
]

export interface UsageAlertsOptions {
  storage: Storage
  webhookUrl: string
  /** The current limits (the same numbers as the page). */
  limits: () => LimitView[]
  fetch?: typeof fetch
  timeoutMs?: number
  now?: () => Date
  log?: (line: string) => void
}

type Threshold = 80 | 100

export function alertMessage(limit: LimitView, threshold: Threshold): string {
  const pct = limit.cap > 0 ? Math.round((limit.used / limit.cap) * 100) : 100
  const head = threshold === 100 ? 'Limit reached' : 'Warning: 80% of a limit used'
  const tail = threshold === 100 ? `Users now see: ${limit.whenReached}` : `At the limit: ${limit.whenReached}`
  return `[Homes by Rocco] ${head}. ${limit.label}, ${limit.windowLabel}: ${limit.used} of ${limit.cap} (${pct}%), cap ${limit.setting}. ${tail}`
}

export class UsageAlerts {
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly now: () => Date
  private readonly log: (line: string) => void
  private running: Promise<number> | undefined

  constructor(private readonly options: UsageAlertsOptions) {
    this.fetchImpl = options.fetch ?? fetch
    this.timeoutMs = options.timeoutMs ?? ALERT_TIMEOUT_MS
    this.now = options.now ?? (() => new Date())
    this.log = options.log ?? (line => console.log(line))
    options.storage.migrate(ALERTS_NAMESPACE, alertMigrations)
  }

  /** Whether `threshold` of `limit` was already sent in the current window. */
  private alreadySent(limit: LimitView, threshold: Threshold, now: Date): boolean {
    const row = this.options.storage.db.prepare('SELECT sent_ms FROM monitor_alerts WHERE limit_id = ? AND threshold = ?')
      .get(limit.id, threshold) as { sent_ms: number } | undefined
    if (!row) return false
    const sent = Number(row.sent_ms)
    if (limit.window === 'all-time') return true
    if (limit.window === 'utc-day') return utcDay(new Date(sent)) === utcDay(now)
    return sent > now.getTime() - (limit.windowMs ?? 0)
  }

  private markSent(limitId: string, thresholds: Threshold[], now: Date): void {
    const stmt = this.options.storage.db.prepare(`INSERT INTO monitor_alerts (limit_id, threshold, sent_ms) VALUES (?, ?, ?)
      ON CONFLICT (limit_id, threshold) DO UPDATE SET sent_ms = excluded.sent_ms`)
    for (const t of thresholds) stmt.run(limitId, t, now.getTime())
  }

  private async post(text: string): Promise<boolean> {
    try {
      const res = await this.fetchImpl(this.options.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs)
      })
      await res.body?.cancel().catch(() => undefined)
      if (!res.ok) {
        this.log(`[alerts] webhook answered ${res.status}; will retry on the next check`)
        return false
      }
      return true
    } catch (error) {
      // Only the error's type: a message could hold the webhook URL.
      this.log(`[alerts] could not reach the webhook (${error instanceof Error ? error.name : 'error'}); will retry on the next check`)
      return false
    }
  }

  /** One pass over the limits. Resolves to the number of messages sent; never rejects. */
  check(): Promise<number> {
    this.running ??= this.pass().catch((error: unknown) => {
      this.log(`[alerts] check failed (${error instanceof Error ? error.name : 'error'})`)
      return 0
    }).finally(() => {
      this.running = undefined
    })
    return this.running
  }

  private async pass(): Promise<number> {
    const now = this.now()
    let sent = 0
    for (const limit of this.options.limits()) {
      if (limit.state !== 'warning' && limit.state !== 'reached') continue
      if (limit.cap <= 0) continue
      const threshold: Threshold = limit.state === 'reached' ? 100 : 80
      if (this.alreadySent(limit, threshold, now)) continue
      if (!(await this.post(alertMessage(limit, threshold)))) continue
      // Reaching 100% straight away also settles the 80% message for this window.
      this.markSent(limit.id, threshold === 100 ? [100, 80] : [80], now)
      sent++
    }
    return sent
  }

  /** Checks now and then every `intervalMs`; returns a stop function. The timer never keeps the process alive. */
  start(intervalMs: number = ALERT_INTERVAL_MS): () => void {
    void this.check()
    const timer = setInterval(() => void this.check(), intervalMs)
    timer.unref()
    return () => clearInterval(timer)
  }
}

/**
 * Starts the alert timer when a webhook is configured and there is a database to remember what was
 * sent; otherwise starts nothing and returns undefined. Returns the stop function.
 */
export function startUsageAlerts(
  webhookUrl: string | undefined,
  storage: Storage | undefined,
  limits: () => LimitView[],
  options: Pick<UsageAlertsOptions, 'fetch' | 'timeoutMs' | 'now' | 'log'> & { intervalMs?: number } = {}
): (() => void) | undefined {
  if (!webhookUrl || !storage) return undefined
  const { intervalMs, ...rest } = options
  return new UsageAlerts({ ...rest, storage, webhookUrl, limits }).start(intervalMs)
}
