import { DAY_WINDOW_MS, MONTH_WINDOW_MS, safeCap, type Caps, type WindowCounts } from './ledger.js'

// What `pnpm usage` prints: the ledger's counts next to the caps. RentCast has no usage endpoint,
// so this ledger is the only number the code can check; RentCast's dashboard is the authority.

export interface BillingPeriod {
  /** First instant of the period (00:00 UTC on the billing day). */
  start: Date
  /** First instant of the next period. */
  end: Date
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
}

/** The billing day in a given month, moved back to the month's last day when the month is shorter. */
function anchorIn(year: number, month: number, billingDay: number): number {
  return Date.UTC(year, month, Math.min(billingDay, daysInMonth(year, month)))
}

/** The billing period that holds `now`, for a period starting on `billingDay` of each month (UTC). */
export function billingPeriod(now: Date, billingDay: number): BillingPeriod {
  const day = Math.min(31, Math.max(1, Math.floor(billingDay)))
  const y = now.getUTCFullYear()
  const m = now.getUTCMonth()
  const thisMonth = anchorIn(y, m, day)
  if (now.getTime() >= thisMonth) return { start: new Date(thisMonth), end: new Date(anchorIn(y, m + 1, day)) }
  return { start: new Date(anchorIn(y, m - 1, day)), end: new Date(thisMonth) }
}

/** Anything that can count ledger rows in a time range: the ledger, or a read-only connection. */
export interface RequestCounter {
  countBetween(fromMs: number, toMs: number): WindowCounts
}

export interface UsageReport {
  /** Every attempt in the last 31 days, against the monthly cap. */
  rollingMonth: { used: number, cap: number }
  /** Every attempt in the last 24 hours, against the daily cap. */
  rollingDay: { used: number, cap: number }
  /** Not enforced: the current billing period, to compare with RentCast's dashboard. */
  period: BillingPeriod & { billingDay: number, attempts: number, http200: number, pending: number }
  /** What a server running with these caps would do now; the monthly cap wins when both are hit. */
  exhausted: 'monthly-cap' | 'daily-cap' | null
}

/** Reads only. `caps` are the caller's: a server started with other caps enforces those instead. */
export function usageReport(counter: RequestCounter, caps: Caps, now: Date, billingDay: number): UsageReport {
  const t = now.getTime()
  // Same windows as RequestLedger.status: strictly after the window start, up to and including now.
  const month = counter.countBetween(t - MONTH_WINDOW_MS + 1, t + 1).total
  const day = counter.countBetween(t - DAY_WINDOW_MS + 1, t + 1).total
  const monthlyCap = safeCap(caps.monthlyCap)
  const dailyCap = safeCap(caps.dailyCap)
  const period = billingPeriod(now, billingDay)
  const counts = counter.countBetween(period.start.getTime(), period.end.getTime())
  return {
    rollingMonth: { used: month, cap: monthlyCap },
    rollingDay: { used: day, cap: dailyCap },
    period: { ...period, billingDay, attempts: counts.total, http200: counts.http200, pending: counts.pending },
    exhausted: month >= monthlyCap ? 'monthly-cap' : day >= dailyCap ? 'daily-cap' : null
  }
}

const day = (d: Date): string => d.toISOString().slice(0, 10)

export function formatUsage(report: UsageReport, ledgerFile?: string): string {
  const { rollingMonth, rollingDay, period, exhausted } = report
  const state = exhausted === null ? 'requests allowed' : `BLOCKED by the ${exhausted === 'monthly-cap' ? 'monthly' : 'daily'} cap`
  return [
    'RentCast usage, from the local request ledger',
    ...(ledgerFile === undefined ? [] : [`Ledger: ${ledgerFile}`]),
    '',
    `Against the caps in this shell's settings (every attempt counts, failed ones too): ${state}`,
    `  last ${MONTH_WINDOW_MS / DAY_WINDOW_MS} days   ${rollingMonth.used} / ${rollingMonth.cap}   (RENTCAST_MONTHLY_CAP)`,
    `  last 24 hours  ${rollingDay.used} / ${rollingDay.cap}   (RENTCAST_DAILY_CAP)`,
    '  A server started with other caps enforces its own: run this with the server\'s settings.',
    '',
    `Billing period ${day(period.start)} to ${day(period.end)} (starts on day ${period.billingDay}, UTC; RENTCAST_BILLING_DAY)`,
    `  attempts       ${period.attempts}`,
    `  HTTP 200       ${period.http200}   (RentCast bills successful responses)`,
    `  never settled  ${period.pending}   (the process stopped mid-request; RentCast may have billed these too)`,
    '',
    'RentCast\'s dashboard is the authority: https://app.rentcast.io/app/api',
    'This ledger cannot see requests made elsewhere with the same key (the docs playground, another',
    'machine or environment with its own data directory).'
  ].join('\n')
}
