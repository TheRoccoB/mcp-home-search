// Records real RentCast responses into the fixtures directory: FIXTURES_DIR when set (for example a
// private directory outside this public repo), else fixtures/rentcast/, replacing the synthetic set.
// Run by hand only, never in CI. It spends real requests (one per entry in
// src/rentcast/plan.ts), goes through the same ledger and caps as the server, prints the ledger
// before and after, and refuses without --yes.
//
//   pnpm record-fixtures            # prints the plan and the ledger, spends nothing
//   op run --env-file=<template> -- pnpm record-fixtures --yes
//   FIXTURES_DIR=/some/private/dir op run --env-file=<template> -- pnpm record-fixtures --yes
//
// Needs RENTCAST_ENABLED=true and RENTCAST_API_KEY in the environment at run time.
import { loadConfig } from '../src/config.js'
import { FIXTURE_PLAN, RentCastClient, recordFixtures } from '../src/rentcast/index.js'
import { Storage } from '../src/storage/index.js'

const args = process.argv.slice(2)
const unknown = args.filter(a => a !== '--yes' && a !== '--')
if (unknown.length > 0) {
  console.error(`Unknown argument(s): ${unknown.join(' ')}. The only option is --yes.`)
  process.exit(64)
}

const config = loadConfig()
const storage = Storage.openInDataDir(config.dataDir)
try {
  const client = new RentCastClient({ config: config.rentcast, storage })
  const outcome = await recordFixtures({
    client,
    plan: FIXTURE_PLAN,
    outDir: config.fixturesDir,
    yes: args.includes('--yes'),
    enabled: config.rentcast.enabled,
    hasApiKey: config.rentcast.apiKey !== undefined
  })
  process.exitCode = outcome.exitCode
} finally {
  storage.close()
}
