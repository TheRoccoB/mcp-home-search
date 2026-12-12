import fs from 'node:fs'
import path from 'node:path'
import type { RentCastClient } from './client.js'
import type { FixtureFile } from './fixtures.js'
import type { BudgetStatus } from './ledger.js'
import type { FixturePlanEntry } from './plan.js'
import { normalizeQuery, queryKey } from './query.js'
import type { RentCastListing } from './schema.js'

// The logic behind scripts/record-fixtures.ts, kept here so it can be tested without a network.
// It spends real RentCast requests, so it prints the plan and the ledger and does nothing more
// unless it was given --yes, and it refuses outright if the caps cannot cover the whole plan.

export interface RecordOptions {
  client: RentCastClient
  plan: readonly FixturePlanEntry[]
  outDir: string
  yes: boolean
  enabled: boolean
  hasApiKey: boolean
  log?: (line: string) => void
}

export interface RecordOutcome {
  exitCode: number
  written: string[]
}

/**
 * Agent, office and builder contact details are people's personal data, and this repo is public:
 * agents become "(redacted)" and offices keep only their business name.
 */
export function scrubListing(listing: RentCastListing): RentCastListing {
  const out: RentCastListing = { ...listing }
  if (out.listingAgent) out.listingAgent = { name: '(redacted)' }
  if (out.listingOffice) out.listingOffice = { name: out.listingOffice.name ?? null }
  if (out.builder) out.builder = { name: out.builder.name ?? null, development: out.builder.development ?? null }
  return out
}

function describeBudget(b: BudgetStatus): string {
  return `last 31 days: ${b.monthly.used}/${b.monthly.cap} used; last 24 hours: ${b.daily.used}/${b.daily.cap} used`
}

function printLedger(client: RentCastClient, log: (line: string) => void, heading: string): void {
  log(`${heading}: ${describeBudget(client.budget())} (${client.ledger.totalCount()} requests ever)`)
  for (const row of client.ledger.recent(10)) {
    log(`  #${row.id} ${row.requested_at} ${row.outcome}${row.http_status ? ` ${row.http_status}` : ''} ${row.query_key}`)
  }
}

export async function recordFixtures(options: RecordOptions): Promise<RecordOutcome> {
  const log = options.log ?? console.log
  const { client, plan } = options
  const n = plan.length

  log(`This will spend up to ${n} RentCast request${n === 1 ? '' : 's'} (fewer if a fresh cached response exists):`)
  for (const entry of plan) log(`  ${entry.name}: ${queryKey(normalizeQuery(entry.query))}`)
  log(`Fixtures directory: ${options.outDir}`)
  printLedger(client, log, 'Ledger before')

  if (!options.yes) {
    log(`Refusing: nothing was requested. Run again with --yes to spend up to ${n} request${n === 1 ? '' : 's'}.`)
    return { exitCode: 2, written: [] }
  }
  if (!options.enabled || !options.hasApiKey) {
    log('Refusing: RENTCAST_ENABLED must be true and RENTCAST_API_KEY set (inject it at run time, never in a file).')
    return { exitCode: 3, written: [] }
  }
  const budget = client.budget()
  if (budget.monthly.remaining < n || budget.daily.remaining < n) {
    log(`Refusing: the caps leave ${budget.monthly.remaining} this month and ${budget.daily.remaining} today, `
      + `fewer than the ${n} this plan needs. Raising a cap is a decision for the maintainer.`)
    return { exitCode: 4, written: [] }
  }

  const written: string[] = []
  let exitCode = 0
  fs.mkdirSync(options.outDir, { recursive: true })
  for (const entry of plan) {
    const result = await client.search(entry.query)
    if (result.source !== 'live' && result.source !== 'cache') {
      log(`  ${entry.name}: FAILED (${result.refused?.message ?? result.error ?? result.source}); stopping.`)
      exitCode = 1
      break
    }
    const fixture: FixtureFile = {
      synthetic: false,
      name: entry.name,
      description: `Recorded from RentCast: ${entry.description}. Listing agent and office contact details removed.`,
      kind: result.query.kind,
      query: entry.query,
      queryKey: result.queryKey,
      recordedAt: result.dataAsOf ?? new Date().toISOString(),
      response: {
        status: 200,
        headers: {
          'x-limit': String(result.query.limit),
          'x-offset': String(result.query.offset),
          ...(result.totalCount === null ? {} : { 'x-total-count': String(result.totalCount) })
        },
        body: result.listings.map(scrubListing)
      }
    }
    const file = path.join(options.outDir, `${entry.name}.json`)
    fs.writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`)
    written.push(file)
    log(`  ${entry.name}: ${result.listings.length} listings (${result.source}) -> ${file}`)
  }

  printLedger(client, log, 'Ledger after')
  return { exitCode, written }
}
