import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RentCastClient } from '../../src/rentcast/client.js'
import { loadFixtures } from '../../src/rentcast/fixtures.js'
import { FIXTURE_PLAN } from '../../src/rentcast/plan.js'
import { recordFixtures, scrubListing } from '../../src/rentcast/record.js'
import { Storage } from '../../src/storage/index.js'

const dirs: string[] = []
const stores: Storage[] = []
afterEach(() => {
  for (const s of stores.splice(0)) s.close()
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const RECORDED = {
  id: '1-Example-Rd,-Austin,-TX-78701',
  formattedAddress: '1 Example Rd, Austin, TX 78701',
  price: 300000,
  listingAgent: { name: 'Pat Example', phone: '5125550100', email: 'pat@example.com', website: 'https://example.com/pat' },
  listingOffice: { name: 'Example Office', phone: '5125550101', email: 'office@example.com', website: 'https://example.com' }
}

function setup(caps = { monthlyCap: 50, dailyCap: 15 }, enabled = true) {
  const storage = Storage.openInMemory()
  stores.push(storage)
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'homes-record-'))
  dirs.push(outDir)
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify([RECORDED]), { status: 200 }))
  const config = { enabled, apiKey: enabled ? 'test-key-not-real' : undefined, billingDay: 11, ...caps }
  const client = new RentCastClient({ config, storage, fetch: fetchImpl })
  const lines: string[] = []
  const run = (yes: boolean) => recordFixtures({
    client,
    plan: FIXTURE_PLAN,
    outDir,
    yes,
    enabled,
    hasApiKey: enabled,
    log: l => lines.push(l)
  })
  return { client, fetchImpl, outDir, lines, run }
}

describe('recordFixtures', () => {
  it('prints how many requests it will spend and refuses without --yes', async () => {
    const { fetchImpl, lines, outDir, run } = setup()
    const outcome = await run(false)
    expect(outcome.exitCode).toBe(2)
    expect(lines[0]).toContain(`spend up to ${FIXTURE_PLAN.length} RentCast requests`)
    expect(lines.some(l => l.startsWith('Ledger before: last 31 days: 0/50 used'))).toBe(true)
    expect(lines.at(-1)).toMatch(/^Refusing: nothing was requested/)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(fs.readdirSync(outDir)).toEqual([])
  })

  it('refuses when RentCast is not enabled, even with --yes', async () => {
    const { fetchImpl, run } = setup(undefined, false)
    expect((await run(true)).exitCode).toBe(3)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('refuses up front when the caps cannot cover the whole plan', async () => {
    const { fetchImpl, run, lines } = setup({ monthlyCap: 50, dailyCap: FIXTURE_PLAN.length - 1 })
    expect((await run(true)).exitCode).toBe(4)
    expect(lines.at(-1)).toMatch(/^Refusing: the caps leave/)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('with --yes, records every planned query, scrubs contacts and prints the ledger after', async () => {
    const { client, fetchImpl, outDir, lines, run } = setup()
    const outcome = await run(true)
    expect(outcome.exitCode).toBe(0)
    expect(fetchImpl).toHaveBeenCalledTimes(FIXTURE_PLAN.length)
    expect(client.ledger.totalCount()).toBe(FIXTURE_PLAN.length)
    expect(lines.some(l => l.startsWith(`Ledger after: last 31 days: ${FIXTURE_PLAN.length}/50 used`))).toBe(true)

    const written = loadFixtures(outDir)
    expect(written).toHaveLength(FIXTURE_PLAN.length)
    for (const f of written) {
      expect(f.synthetic).toBe(false)
      const text = JSON.stringify(f)
      expect(text).not.toContain('Pat Example')
      expect(text).not.toContain('5125550100')
      expect(text).not.toContain('pat@example.com')
      expect(text).not.toContain('test-key-not-real')
    }
  })
})

describe('scrubListing', () => {
  it('drops agent details and office contact details', () => {
    const scrubbed = scrubListing({ ...RECORDED, builder: { name: 'B', development: 'D', phone: '1', website: 'w' } })
    expect(scrubbed.listingAgent).toEqual({ name: '(redacted)' })
    expect(scrubbed.listingOffice).toEqual({ name: 'Example Office' })
    expect(scrubbed.builder).toEqual({ name: 'B', development: 'D' })
    expect(scrubbed.price).toBe(300000)
  })
})
