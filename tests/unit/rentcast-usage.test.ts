import { describe, expect, it } from 'vitest'
import { RequestLedger } from '../../src/rentcast/ledger.js'
import { billingPeriod, formatUsage, usageReport } from '../../src/rentcast/usage.js'
import { Storage } from '../../src/storage/index.js'

const at = (iso: string) => new Date(iso)
const iso = (p: { start: Date, end: Date }) => [p.start.toISOString().slice(0, 10), p.end.toISOString().slice(0, 10)]

describe('billingPeriod', () => {
  it('starts on the billing day itself', () => {
    expect(iso(billingPeriod(at('2026-12-11T00:00:00Z'), 11))).toEqual(['2026-12-11', '2027-01-11'])
  })

  it('uses the previous month before the billing day, across a year boundary', () => {
    expect(iso(billingPeriod(at('2027-01-10T23:59:59Z'), 11))).toEqual(['2026-12-11', '2027-01-11'])
  })

  it('moves a billing day past the end of a short month to its last day', () => {
    expect(iso(billingPeriod(at('2027-02-28T12:00:00Z'), 31))).toEqual(['2027-02-28', '2027-03-31'])
    expect(iso(billingPeriod(at('2027-02-27T12:00:00Z'), 31))).toEqual(['2027-01-31', '2027-02-28'])
  })
})

describe('usageReport', () => {
  function ledgerWith(rows: [when: string, status: number | null][]) {
    const storage = Storage.openInMemory()
    const ledger = new RequestLedger(storage, { monthlyCap: 50, dailyCap: 15 })
    for (const [when, status] of rows) {
      const r = ledger.reserve(at(when), '/listings/sale', when)
      if (r.id === null) throw new Error('cap hit in test setup')
      if (status !== null) ledger.settle(r.id, status === 200 ? 'ok' : 'error', { httpStatus: status })
    }
    return { storage, ledger }
  }

  it('counts the billing period apart from the rolling windows, and HTTP 200 apart from attempts', () => {
    const { storage, ledger } = ledgerWith([
      ['2026-12-05T10:00:00Z', 200], // before the period, inside the rolling 31 days
      ['2026-12-11T09:00:00Z', 200],
      ['2026-12-20T09:00:00Z', 500],
      ['2026-12-21T08:00:00Z', null], // still pending
      ['2026-12-21T09:00:00Z', 200]
    ])
    const report = usageReport(ledger, { monthlyCap: 50, dailyCap: 15 }, at('2026-12-21T12:00:00Z'), 11)
    expect(report.rollingMonth).toEqual({ used: 5, cap: 50 })
    expect(report.rollingDay).toEqual({ used: 2, cap: 15 })
    expect(report.period.attempts).toBe(4)
    expect(report.period.http200).toBe(2)
    expect(report.period.pending).toBe(1)
    // The same numbers the ledger itself enforces.
    const status = ledger.status(at('2026-12-21T12:00:00Z'))
    expect(report.rollingMonth.used).toBe(status.monthly.used)
    expect(report.rollingDay.used).toBe(status.daily.used)
    expect(report.exhausted).toBeNull()

    const text = formatUsage(report)
    expect(text).toContain('last 31 days   5 / 50')
    expect(text).toContain('last 24 hours  2 / 15')
    expect(text).toContain('Billing period 2026-12-11 to 2027-01-11')
    expect(text).toContain('dashboard is the authority')
    storage.close()
  })

  it('reports an empty ledger and a hit cap', () => {
    const storage = Storage.openInMemory()
    const empty = usageReport(new RequestLedger(storage, { monthlyCap: 50, dailyCap: 0 }), { monthlyCap: 50, dailyCap: 0 }, at('2026-12-21T12:00:00Z'), 11)
    expect(empty.period).toMatchObject({ attempts: 0, http200: 0, pending: 0 })
    expect(formatUsage(empty)).toContain('BLOCKED by the daily cap')
    storage.close()
  })
})
