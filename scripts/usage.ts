// Prints RentCast usage from the local request ledger next to the caps, and home photo searches
// (Serper.dev) when that ledger exists. Read-only: it opens the
// database read-only, creates nothing, runs no migration, uses no network and needs no key.
//
//   pnpm usage
//
// It reads <DATA_DIR>/homes.sqlite, so run it where the server's data directory is, with the
// server's settings (the caps shown are this shell's). It refuses when there is no ledger there,
// rather than report zero. RentCast's dashboard is the authority; see the end of the output.
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { loadConfig } from '../src/config.js'
import { formatPhotoUsage, photoBudget } from '../src/photos/index.js'
import { countRequestsBetween, formatUsage, usageReport } from '../src/rentcast/index.js'
import { DATABASE_FILE_NAME } from '../src/storage/index.js'

const config = loadConfig()
const file = path.resolve(config.dataDir, DATABASE_FILE_NAME)
if (!fs.existsSync(file)) {
  console.error(`usage: no database at ${file}. Nothing was created. Set DATA_DIR to the server's data directory.`)
  process.exit(1)
}
const db = new DatabaseSync(file, { readOnly: true })
try {
  const hasLedger = db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', 'rentcast_requests')
  if (hasLedger === undefined) {
    console.error(`usage: ${file} has no RentCast ledger yet (the server has never set one up there).`)
    process.exitCode = 1
  } else {
    const counter = { countBetween: (from: number, to: number) => countRequestsBetween(db, from, to) }
    console.log(formatUsage(usageReport(counter, config.rentcast, new Date(), config.rentcast.billingDay), file))
  }
  const hasPhotoLedger = db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', 'photo_requests')
  if (hasPhotoLedger !== undefined) {
    console.log(`\n${formatPhotoUsage(photoBudget(db, config.photos, new Date()), config.photos.enabled)}`)
  }
} finally {
  db.close()
}
