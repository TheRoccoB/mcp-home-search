import type { BudgetStatus } from '../rentcast/index.js'
import { collectMonitor, formatDuration, type LimitView, type MonitorSnapshot, type MonitorSources, type RecentRequest } from './monitor.js'
import { MIN_LABEL_SEARCHES, utcDay, type DayUsage, type FetchSource, type UnverifiedCount } from './usage.js'

// The /stats page, the usage monitor: plain server-rendered HTML, no script, no framework, a meta
// refresh every 60 s. Everything on it is a count against a cap, an outbound request described in
// fixed words, a daily total or a server-built criterion label; users' own words are never stored,
// so never shown.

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
  monitor: MonitorSnapshot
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

export type StatsSources = MonitorSources

export function collectStats(sources: StatsSources, now: Date = new Date()): StatsSnapshot {
  const since = utcDay(daysAgo(now, STATS_DAYS - 1))
  return {
    generatedAt: now.toISOString(),
    dataMode: sources.dataMode,
    rentcastEnabled: sources.rentcastEnabled,
    budget: sources.ledger ? sources.ledger.status(now) : null,
    rentcastDays: sources.ledger ? sources.ledger.dailyCounts(new Date(`${since}T00:00:00.000Z`)) : [],
    days: sources.usage ? sources.usage.days(since) : [],
    unverified: sources.usage ? sources.usage.topUnverified(utcDay(daysAgo(now, UNVERIFIED_DAYS - 1))) : [],
    monitor: collectMonitor(sources, now)
  }
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[c]!)
}

function pct(rate: number | null): string {
  return rate === null ? '—' : `${Math.round(rate * 100)}%`
}

const STATE_TEXT: Record<LimitView['state'], { icon: string, text: string }> = {
  off: { icon: '○', text: 'Off' },
  ok: { icon: '●', text: 'Within limit' },
  warning: { icon: '▲', text: 'Warning: 80% used' },
  reached: { icon: '■', text: 'Limit reached' }
}

function percent(share: number | null): string {
  return share === null ? '—' : `${Math.round(share * 100)}%`
}

function timeNote(l: LimitView): string {
  if (l.state === 'off') return l.offReason ?? ''
  if (l.window === 'all-time') return 'All time: this count never goes down by itself.'
  if (l.window === 'utc-day') return `Resets at midnight UTC, in ${formatDuration(l.freesInMs ?? 0)}. Counted in memory, so a restart also resets it.`
  if (l.used === 0) return 'Nothing counted in this window.'
  return l.freesInMs === null ? '' : `The oldest counted request leaves the window in ${formatDuration(l.freesInMs)}.`
}

function limitRow(l: LimitView): string {
  const width = l.share === null ? (l.state === 'reached' ? 100 : 0) : Math.min(1, l.share) * 100
  const st = STATE_TEXT[l.state]
  const summary = `${l.label}, ${l.windowLabel}: ${l.used} of ${l.cap} used (${percent(l.share)}). ${st.text}.`
  return `<li class="limit state-${l.state}">
    <div class="limit-head"><span class="limit-name">${escapeHtml(l.label)} <span class="muted">· ${escapeHtml(l.windowLabel)}</span></span>
      <span class="limit-num"><strong>${l.used} of ${l.cap}</strong> <span class="muted">${percent(l.share)}</span></span></div>
    <div class="bar" role="img" aria-label="${escapeHtml(summary)}" title="${escapeHtml(summary)}"><span class="fill" style="width:${width.toFixed(1)}%"></span><span class="tick" aria-hidden="true"></span></div>
    <p class="limit-state"><span class="badge" aria-hidden="true">${st.icon}</span> <strong>${st.text}</strong>${l.state === 'off' ? '' : ` <span class="muted">· cap set by <code>${l.setting}</code></span>`}</p>
    <p class="muted">${escapeHtml(timeNote(l))}</p>
    ${l.state === 'reached' ? `<p class="reached">What users see now: ${escapeHtml(l.whenReached)}</p>` : l.state === 'warning' ? `<p class="muted">At the limit: ${escapeHtml(l.whenReached)}</p>` : ''}
  </li>`
}

/** One line on the places file: no requests and no cap, only what it covers and how old it is. */
function mapDataLine(d: MonitorSnapshot['mapData']): string {
  if (!d) return ''
  if (!d.installed) return '<p class="muted">Map data: no places file is installed, so map criteria are reported as not verified.</p>'
  const area = d.coverage ? `covers ${escapeHtml(d.coverage)}` : 'coverage not recorded in the file'
  const date = d.dataDate ? `, OpenStreetMap data from ${escapeHtml(d.dataDate)}` : ''
  const schools = d.schoolsNationwide ? '; schools nationwide (NCES)' : ''
  return `<p class="muted">Map data (places file on this server, no outbound requests): ${area}${date}${schools}.</p>`
}

function limitsSection(s: StatsSnapshot): string {
  const m = s.monitor
  const on = m.limits.filter(l => l.state !== 'off')
  const headline = on.length === 0
    ? 'No limited service is in use on this server.'
    : m.overall === 'reached'
      ? `${on.filter(l => l.state === 'reached').length} limit reached.`
      : m.overall === 'warning' ? `${on.filter(l => l.state === 'warning').length} limit at 80% or more.` : 'Every limit in use is below 80%.'
  const mail = m.limits.some(l => l.service === 'mail')
    ? ''
    : '<p class="muted">Login-code mail is not shown: login is off on this server (<code>AUTH_REQUIRED=false</code>).</p>'
  const map = mapDataLine(m.mapData)
  return `<p class="headline overall-${m.overall}"><span class="badge" aria-hidden="true">${STATE_TEXT[m.overall].icon}</span> ${escapeHtml(headline)}</p>
    <ul class="limits">${m.limits.map(limitRow).join('')}</ul>
    ${mail}${map}
    <p class="muted">Every request sent counts, failed ones too. Bars turn amber at 80% (the tick mark) and red at 100%. ${m.alerts.configured
      ? 'Alerts: a message goes to the configured webhook at 80% and at 100% of each cap, once per threshold per window.'
      : 'Alerts: off (no <code>ALERT_WEBHOOK_URL</code>); the same numbers are at <a href="/stats.json">/stats.json</a> for an alert job.'}</p>`
}

function recentSection(s: StatsSnapshot): string {
  const r = s.monitor.recent
  if (s.monitor.dataMode === 'fixtures') return '<p class="muted">Fixtures mode: this server sends no outbound requests to paid services.</p>'
  if (r.length === 0) return '<p class="muted">No outbound requests recorded yet.</p>'
  const row = (x: RecentRequest) => `<tr class="outcome-${x.outcome}"><td>${escapeHtml(x.at.replace('T', ' ').slice(5, 19))}</td><td>${x.service}</td>`
    + `<td>${escapeHtml(x.what)}</td><td>${x.outcome === 'ok' ? 'OK' : x.outcome === 'failed' ? 'Failed' : 'Pending'}</td>`
    + `<td>${x.httpStatus ?? '—'}</td><td>${escapeHtml(x.note)}</td></tr>`
  return `<table><caption>Last ${r.length} outbound requests, newest first (UTC)</caption><thead><tr><th>Time</th><th>Service</th><th>Request</th><th>Outcome</th><th>HTTP</th><th>Note</th></tr></thead><tbody>${r.map(row).join('')}</tbody></table>
    <p class="muted">No places, addresses, listing ids, emails or IP addresses are shown; notes are fixed wording, never the raw error.</p>`
}

function searchesChart(s: StatsSnapshot): string {
  const days = s.monitor.searchesPerDay
  const max = Math.max(1, ...days.map(d => d.searches))
  const rows = days.slice().reverse().map(d => `<li><span class="day">${d.day.slice(5)}</span>`
    + `<span class="dbar" title="${d.day}: ${d.searches} searches"><span style="width:${((d.searches / max) * 100).toFixed(1)}%"></span></span>`
    + `<span class="dnum">${d.searches}</span></li>`).join('')
  // Searches the listings service did not answer at all (nothing was searched): only on days with some.
  const down = days.filter(d => d.listingsUnavailable > 0).reverse()
  const downLine = down.length > 0
    ? `<p class="limited">Searches where the listings service did not answer (nothing searched): ${down.map(d => `${d.day.slice(5)}: ${d.listingsUnavailable}`).join(', ')}</p>`
    : ''
  // Requests to /mcp refused by the rate limit (MCP_RATE_LIMIT_PER_*): shown only on days with some.
  const limited = days.filter(d => d.rateLimited > 0).reverse()
  const limitedLine = limited.length > 0
    ? `<p class="limited">Requests refused by the /mcp rate limit: ${limited.map(d => `${d.day.slice(5)}: ${d.rateLimited}`).join(', ')}</p>`
    : ''
  return `<figure class="days"><figcaption>Searches per day, last ${days.length} days (UTC), newest first</figcaption><ol aria-hidden="true">${rows}</ol>
    <p class="sr-only">${days.map(d => `${d.day}: ${d.searches}`).join('; ')}</p>${downLine}${limitedLine}</figure>`
}

function budgetSection(s: StatsSnapshot): string {
  if (s.dataMode === 'fixtures' || !s.budget) return ''
  const rows = s.rentcastDays.map(d => `<tr><td>${d.day}</td><td>${d.total}</td><td>${d.ok}</td><td>${d.error}</td><td>${d.pending}</td></tr>`).join('')
  return rows
    ? `<details><summary>RentCast requests per day</summary><table><caption>RentCast requests per day (UTC)</caption><thead><tr><th>Day</th><th>Sent</th><th>OK</th><th>Failed</th><th>No answer yet</th></tr></thead><tbody>${rows}</tbody></table></details>`
    : `<p class="muted">No RentCast requests in the last ${STATS_DAYS} days.</p>`
}

function searchesSection(s: StatsSnapshot): string {
  if (s.days.length === 0) return `<p class="muted">No searches in the last ${STATS_DAYS} days.</p>`
  const total = sumFetches(s.days)
  const overall = cacheHitRate(total)
  const searches = s.days.reduce((n, d) => n + d.searches, 0)
  const freeText = s.days.reduce((n, d) => n + d.freeTextCriteria, 0)
  const rows = s.days.map((d) => {
    const hr = cacheHitRate(d.fetches)
    return `<tr><td>${d.day}</td><td>${d.searches}</td><td>${d.ok}</td><td>${d.refused}</td><td>${d.clarify}</td><td>${d.unavailable}</td>`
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
    <table><caption>Searches per day (UTC)</caption><thead><tr><th>Day</th><th>Searches</th><th>Searched</th><th>Refused</th><th>Asked a question</th><th>Listings down</th><th>Live lookups</th><th>Cache hits</th><th>Nothing to serve</th><th>Fixture lookups</th><th>Hit rate</th><th>Free text</th></tr></thead><tbody>${rows}</tbody></table>
    <p class="muted">"Refused" covers fair-housing refusals. "Asked a question" covers unclear towns and "family-friendly" wording. "Listings down" counts searches where the listings service answered no request, so nothing was searched (before this column existed they were counted under "Searched"). A search can make more than one listing lookup (one per town circle). Cache hits include stale copies served when the cap was reached. "Nothing to serve" means no live request was allowed (RentCast off, or a cap reached) or it failed, and nothing was cached. "Free text" counts criteria given in the user's own words; only the number is kept, never the words.</p>`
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
:root{color-scheme:light dark;--bg:#fbfaf7;--fg:#1d1d1b;--muted:#5f5d57;--line:#dedad1;--card:#fff;--accent:#2a62c9;--track:#dbe5f6;--warn:#fbb315;--crit:#dc3c3d;--crit-text:#a3201f}
@media (prefers-color-scheme:dark){:root{--bg:#161614;--fg:#ecebe6;--muted:#a9a69d;--line:#34332f;--card:#1f1f1c;--accent:#6f9ef0;--track:#26324a;--warn:#fbb315;--crit:#e25a5a;--crit-text:#f0938e}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:960px;margin:0 auto;padding:24px 16px 48px}h1{font-size:1.5rem;margin:0 0 4px}h2{font-size:1.1rem;margin:32px 0 8px;padding-top:16px;border-top:1px solid var(--line)}
.muted{color:var(--muted);font-size:.875rem;margin:4px 0}code{font-size:.85em}a{color:var(--accent)}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.headline{font-size:1.05rem;font-weight:600;margin:12px 0}.overall-warning .badge{color:#a86a00}.overall-reached .badge{color:var(--crit-text)}
@media (prefers-color-scheme:dark){.overall-warning .badge{color:var(--warn)}}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin:12px 0}
.tile{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px;display:flex;flex-direction:column;gap:2px}.tile strong{font-size:1.5rem;font-variant-numeric:tabular-nums}
.limits{list-style:none;margin:0;padding:0;display:grid;gap:12px}
.limit{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px}
.limit p{margin:4px 0}.limit-head{display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px}
.limit-num{font-variant-numeric:tabular-nums}.limit-num strong{font-size:1.1rem}
.bar{position:relative;height:10px;border-radius:5px;background:var(--track);overflow:hidden}
.bar .fill{display:block;height:100%;border-radius:0 4px 4px 0;background:var(--accent)}
.bar .tick{position:absolute;top:0;bottom:0;left:80%;width:2px;background:var(--bg)}
.state-warning .fill{background:var(--warn)}.state-reached .fill{background:var(--crit)}.state-off .fill{background:var(--muted)}.state-off .bar{background:var(--line)}
.state-warning{border-color:#d9a21d}.state-reached{border-color:var(--crit)}
.state-warning .badge{color:#a86a00}.state-reached .badge{color:var(--crit-text)}.state-ok .badge{color:var(--accent)}.state-off .badge{color:var(--muted)}
@media (prefers-color-scheme:dark){.state-warning .badge{color:var(--warn)}}
.reached{color:var(--crit-text);font-weight:600}
.days{margin:12px 0}.days figcaption{font-weight:600;margin-bottom:6px}.days ol{list-style:none;margin:0;padding:0;display:grid;gap:3px}
.days li{display:grid;grid-template-columns:3.2em 1fr 3em;gap:8px;align-items:center;font-variant-numeric:tabular-nums;font-size:.875rem}
.dbar{height:12px;display:block}.dbar span{display:block;height:100%;min-width:0;background:var(--accent);border-radius:0 4px 4px 0}.dnum{text-align:right}.day{color:var(--muted)}
details{margin:12px 0}summary{cursor:pointer;color:var(--muted)}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;margin:12px 0;font-variant-numeric:tabular-nums}caption{text-align:left;font-weight:600;padding-bottom:4px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);white-space:nowrap}td.label{white-space:normal;min-width:12em}th{font-size:.8rem;color:var(--muted);font-weight:600}
.outcome-failed td:nth-child(4){color:var(--crit-text);font-weight:600}
`

export function renderStatsPage(s: StatsSnapshot): string {
  const wrap = (html: string) => html.replace(/<table>/g, '<div class="scroll"><table>').replace(/<\/table>/g, '</table></div>')
  const m = s.monitor
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="${m.refreshSeconds}">
<meta name="robots" content="noindex"><title>Homes by Rocco: usage monitor</title><style>${STYLE}</style></head>
<body><main>
<h1>Homes by Rocco: usage monitor</h1>
<p class="muted">Generated ${escapeHtml(s.generatedAt.replace('T', ' ').slice(0, 19))} UTC · refreshes every ${m.refreshSeconds} s · data mode <code>${s.dataMode}</code> · commit <code>${m.commit ? escapeHtml(m.commit.slice(0, 12)) : 'unknown'}</code> · <a href="/stats.json">JSON</a></p>
<h2>Limits</h2>
${limitsSection(s)}
<h2>Recent outbound requests</h2>
${wrap(recentSection(s))}
${wrap(budgetSection(s))}
<h2>Searches and cache</h2>
${searchesChart(s)}
${wrap(searchesSection(s).replace('<table>', '<details><summary>Searches per day in detail</summary><table>').replace('</table>', '</table></details>'))}
<h2>Unverified criteria</h2>
${wrap(unverifiedSection(s))}
<p class="muted">What is kept: counts of requests sent to each paid or limited service (time and outcome, no place or address shown), searches per day by outcome, listing lookups by source, labels of known criteria the server could not measure, and the number of free-text wishes. Not kept: users' own words, who searched, IP addresses, places searched.</p>
</main></body></html>
`
}
