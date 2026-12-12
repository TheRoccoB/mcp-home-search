// Prints RentCast usage from the local request ledger next to the caps. Read-only: no network, no
// key needed, spends nothing.
//
//   pnpm usage
//
// It reads the ledger in DATA_DIR, so run it where the server's data directory is (on the box for
// production). RentCast's dashboard is the authority; see the last lines of the output.
import { loadConfig } from '../src/config.js'
import { RequestLedger, formatUsage, usageReport } from '../src/rentcast/index.js'
import { Storage } from '../src/storage/index.js'

const config = loadConfig()
const storage = Storage.openInDataDir(config.dataDir)
try {
  const ledger = new RequestLedger(storage, config.rentcast)
  console.log(formatUsage(usageReport(ledger, new Date(), config.rentcast.billingDay ?? 1)))
} finally {
  storage.close()
}
