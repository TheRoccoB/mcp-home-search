import type { BudgetStatus, RequestLedger } from '../rentcast/index.js'
import { MIN_LABEL_SEARCHES, utcDay, type DayUsage, type FetchSource, type UnverifiedCount, type UsageLog } from './usage.js'

// The /stats page: plain server-rendered HTML, no script, no framework. Everything on it is a
// daily total or a server-built criterion label; users' own words are never stored, so never shown.

export const STATS_DAYS = 14
export const UNVERIFIED_DAYS = 30

export interface StatsSnapshot {
  generatedAt: string
  dataMode: 'fixtures' | 'live'
  rentcastEnabled: boolean
  /** Null in fixtures mode, where no RentCast request is ever made. */
  budget: BudgetStatus | null
  rentcastDays: { day: string, total: number, ok: number, error: number, pending: number }[]
  days: DayUsage[]
  unverified: UnverifiedCount[]
}

export interface HitRate {
  hits: number
  lookups: number
  /** hits / lookups, or null when there were no lookups. */
  rate: number | null
}

/**
 * Share of listing lookups answered from the cache. A lookup is any query that needed RentCast data:
 * answered from the cache (fresh or stale), sent live, or left empty. Fixture lookups do not count.
 */
export function cacheHitRate(fetches: Record<FetchSource, number>): HitRate {
  const hits = fetches.cache + fetches['stale-cache']
  const lookups = hits + fetches.live + fetches.none
  return { hits, lookups, rate: lookups > 0 ? hits / lookups : null }
}

function sumFetches(days: readonly DayUsage[]): Record<FetchSource, number> {
  const total: Record<FetchSource, number> = { 'live': 0, 'cache': 0, 'stale-cache': 0, 'fixture': 0, 'none': 0 }
  for (const d of days) {
    for (const k of Object.keys(total) as FetchSource[]) total[k] += d.fetches[k]
  }
  return total
}

function daysAgo(now: Date, n: number): Date {
  return new Date(now.getTime() - n * 24 * 60 * 60 * 1000)
}

export interface StatsSources {
  dataMode: 'fixtures' | 'live'
  rentcastEnabled: boolean
  usage?: UsageLog
  ledger?: RequestLedger
}

export function collectStats(sources: StatsSources, now: Date = new Date()): StatsSnapshot {
  const since = utcDay(daysAgo(now, STATS_DAYS - 1))
  return {
    generatedAt: now.toISOString(),
    dataMode: sources.dataMode,
    rentcastEnabled: sources.rentcastEnabled,
    budget: sources.ledger ? sources.ledger.status(now) : null,
    rentcastDays: sources.ledger ? sources.ledger.dailyCounts(new Date(`${since}T00:00:00.000Z`)) : [],
    days: sources.usage ? sources.usage.days(since) : [],
    unverified: sources.usage ? sources.usage.topUnverified(utcDay(daysAgo(now, UNVERIFIED_DAYS - 1))) : []
  }
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[c]!)
}

function pct(rate: number | null): string {
  return rate === null ? '—' : `${Math.round(rate * 100)}%`
}

function meter(label: string, used: number, cap: number, note: string): string {
  const share = cap > 0 ? Math.min(1, used / cap) : 1
  const level = share >= 1 ? 'full' : share >= 0.8 ? 'high' : 'ok'
  return `<div class="meter">
    <div class="meter-head"><span>${escapeHtml(label)}</span><strong>${used} of ${cap}</strong></div>
    <div class="bar" role="img" aria-label="${used} of ${cap} used"><span class="${level}" style="width:${(share * 100).toFixed(1)}%"></span></div>
    <p class="muted">${escapeHtml(note)}</p>
  </div>`
}

function budgetSection(s: StatsSnapshot): string {
  if (s.dataMode === 'fixtures' || !s.budget) {
    return `<p>This server runs in fixtures mode (<code>DATA_MODE=fixtures</code>): listings come from files in the repo and no RentCast request is ever sent.</p>`
  }
  const state = !s.rentcastEnabled
    ? 'Live requests are turned off (<code>RENTCAST_ENABLED=false</code>); searches use cached listings only.'
    : s.budget.exhausted === 'monthly-cap'
      ? 'The monthly cap is reached: searches use cached listings only until older requests leave the 31-day window.'
      : s.budget.exhausted === 'daily-cap'
        ? 'The daily cap is reached: searches use cached listings only until older requests leave the 24-hour window.'
        : 'Live requests are allowed.'
  const rows = s.rentcastDays.map(d => `<tr><td>${d.day}</td><td>${d.total}</td><td>${d.ok}</td><td>${d.error}</td><td>${d.pending}</td></tr>`).join('')
  return `<p>${state}</p>
    ${meter('Last 31 days', s.budget.monthly.used, s.budget.monthly.cap, 'Monthly cap (RENTCAST_MONTHLY_CAP). A rolling 31-day window covers any billing month.')}
    ${meter('Last 24 hours', s.budget.daily.used, s.budget.daily.cap, 'Daily cap (RENTCAST_DAILY_CAP).')}
    ${rows
      ? `<table><caption>RentCast requests per day (UTC)</caption><thead><tr><th>Day</th><th>Sent</th><th>OK</th><th>Failed</th><th>No answer yet</th></tr></thead><tbody>${rows}</tbody></table>`
      : `<p class="muted">No RentCast requests in the last ${STATS_DAYS} days.</p>`}`
}

function searchesSection(s: StatsSnapshot): string {
  if (s.days.length === 0) return `<p class="muted">No searches in the last ${STATS_DAYS} days.</p>`
  const total = sumFetches(s.days)
  const overall = cacheHitRate(total)
  const searches = s.days.reduce((n, d) => n + d.searches, 0)
  const freeText = s.days.reduce((n, d) => n + d.freeTextCriteria, 0)
  const rows = s.days.map((d) => {
    const hr = cacheHitRate(d.fetches)
    return `<tr><td>${d.day}</td><td>${d.searches}</td><td>${d.ok}</td><td>${d.refused}</td><td>${d.clarify}</td>`
      + `<td>${d.fetches.live}</td><td>${hr.hits}</td><td>${d.fetches.none}</td><td>${d.fetches.fixture}</td><td>${pct(hr.rate)}</td><td>${d.freeTextCriteria}</td></tr>`
  }).join('')
  const fixtureNote = total.fixture > 0 && overall.lookups === 0
    ? '<p class="muted">Every lookup was answered from fixtures, so there is no cache hit rate to show.</p>'
    : ''
  return `<div class="tiles">
      <div class="tile"><span class="muted">Searches, ${STATS_DAYS} days</span><strong>${searches}</strong></div>
      <div class="tile"><span class="muted">Cache hit rate</span><strong>${pct(overall.rate)}</strong><span class="muted">${overall.hits} of ${overall.lookups} listing lookups</span></div>
      <div class="tile"><span class="muted">Live RentCast lookups</span><strong>${total.live}</strong></div>
      <div class="tile"><span class="muted">Free-text wishes</span><strong>${freeText}</strong><span class="muted">counted, words not kept</span></div>
    </div>
    ${fixtureNote}
    <table><caption>Searches per day (UTC)</caption><thead><tr><th>Day</th><th>Searches</th><th>Searched</th><th>Refused</th><th>Asked a question</th><th>Live lookups</th><th>Cache hits</th><th>Nothing to serve</th><th>Fixture lookups</th><th>Hit rate</th><th>Free text</th></tr></thead><tbody>${rows}</tbody></table>
    <p class="muted">"Refused" covers fair-housing refusals. "Asked a question" covers unclear towns and "family-friendly" wording. A search can make more than one listing lookup (one per town circle). Cache hits include stale copies served when the cap was reached. "Nothing to serve" means no live request was allowed (RentCast off, or a cap reached) or it failed, and nothing was cached. "Free text" counts criteria given in the user's own words; only the number is kept, never the words.</p>`
}

function unverifiedSection(s: StatsSnapshot): string {
  if (s.unverified.length === 0) {
    return `<p class="muted">Nothing yet. A known criterion is listed once it has come up in at least ${MIN_LABEL_SEARCHES} searches in the last ${UNVERIFIED_DAYS} days.</p>`
  }
  const rows = s.unverified.map(u => `<tr><td class="label">${escapeHtml(u.label)}</td><td>${u.searches}</td></tr>`).join('')
  return `<table><caption>Most common unverified criteria, last ${UNVERIFIED_DAYS} days</caption><thead><tr><th>Criterion</th><th>Searches</th></tr></thead><tbody>${rows}</tbody></table>
    <p class="muted">This is the list of data to add next: known criteria the server could not measure, such as distance to a park when map data was unavailable. Labels are built by the server, lowercased, with numbers masked, and shown only after ${MIN_LABEL_SEARCHES} searches. Free-text wishes are counted above, never listed.</p>`
}

const STYLE = `
:root{color-scheme:light dark;--bg:#fbfaf7;--fg:#1d1d1b;--muted:#5f5d57;--line:#dedad1;--card:#fff;--ok:#2f7d4f;--high:#a86a00;--full:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#161614;--fg:#ecebe6;--muted:#a9a69d;--line:#34332f;--card:#1f1f1c;--ok:#5cb281;--high:#e0a43a;--full:#f0796f}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:960px;margin:0 auto;padding:24px 16px 48px}h1{font-size:1.5rem;margin:0 0 4px}h2{font-size:1.1rem;margin:32px 0 8px;padding-top:16px;border-top:1px solid var(--line)}
.muted{color:var(--muted);font-size:.875rem;margin:4px 0}code{font-size:.85em}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin:12px 0}
.tile{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px;display:flex;flex-direction:column;gap:2px}.tile strong{font-size:1.5rem;font-variant-numeric:tabular-nums}
.meter{margin:12px 0}.meter-head{display:flex;justify-content:space-between}.bar{height:10px;border-radius:5px;background:var(--line);overflow:hidden}.bar span{display:block;height:100%}
.bar .ok{background:var(--ok)}.bar .high{background:var(--high)}.bar .full{background:var(--full)}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;margin:12px 0;font-variant-numeric:tabular-nums}caption{text-align:left;font-weight:600;padding-bottom:4px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);white-space:nowrap}td.label{white-space:normal;min-width:12em}th{font-size:.8rem;color:var(--muted);font-weight:600}
`

export function renderStatsPage(s: StatsSnapshot): string {
  const wrap = (html: string) => html.replace(/<table>/g, '<div class="scroll"><table>').replace(/<\/table>/g, '</table></div>')
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Home search: usage</title><style>${STYLE}</style></head>
<body><main>
<h1>Home search: usage</h1>
<p class="muted">Generated ${escapeHtml(s.generatedAt.replace('T', ' ').slice(0, 16))} UTC · data mode <code>${s.dataMode}</code> · daily totals only. Kept: searches per day by outcome, listing lookups by source, RentCast requests, labels of known criteria the server could not measure, and the number of free-text wishes. Not kept: users' own words, who searched, IP addresses, places searched, times of day.</p>
<h2>RentCast requests against the cap</h2>
${wrap(budgetSection(s))}
<h2>Searches and cache</h2>
${wrap(searchesSection(s))}
<h2>Unverified criteria</h2>
${wrap(unverifiedSection(s))}
</main></body></html>
`
}
