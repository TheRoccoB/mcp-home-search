// End to end through a real MCP client over Streamable HTTP on 127.0.0.1, in the default fixtures
// data mode: no key, no network, synthetic listings and measurements.
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../../src/config.js'
import type { SearchHomesInput } from '../../src/core/index.js'
import type { GetHomeDetailsOutput, SearchHomesToolOutput } from '../../src/search/index.js'
import { SAFETY_UNVERIFIED_REASON, WIDGET_META_KEY, type EstimatePaymentOutput, type SearchWidgetMeta } from '../../src/search/index.js'
import { createApp } from '../../src/server.js'

let server: Server
let base: string

beforeAll(async () => {
  const config = loadConfig({ LOG_MCP_REQUESTS: 'false' })
  expect(config.dataMode).toBe('fixtures')
  const app = createApp(config)
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise(resolve => server.close(resolve))
})

async function connect(): Promise<Client> {
  const client = new Client({ name: 'integration-test', version: '0.0.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)))
  return client
}

/** One call on its own connection, as a host would make it. */
async function call<T>(name: string, args: Record<string, unknown>): Promise<{ out: T, meta: Record<string, unknown> | undefined, isError: boolean }> {
  const client = await connect()
  try {
    const result = await client.callTool({ name, arguments: args })
    return { out: result.structuredContent as T, meta: result._meta, isError: result.isError === true }
  } finally {
    await client.close()
  }
}

async function search(args: SearchHomesInput) {
  const r = await call<SearchHomesToolOutput>('search_homes', args as Record<string, unknown>)
  expect(r.isError).toBe(false)
  return r
}

// Five criteria, as in the Seattle comparison where other apps returned nothing.
const seattleFive: SearchHomesInput = {
  locations: [{ city: 'Seattle', state: 'WA' }],
  listing_type: 'sale',
  price: { max: 1200000 },
  bedrooms: { min: 3 },
  year_built: { min: 2000 },
  near: [{ kind: 'park', max_miles: 0.25 }],
  quiet_street: true,
  other_criteria: ['pool'],
  mentioned_protected_characteristics: []
}

const marfa: SearchHomesInput = {
  locations: [{ city: 'Marfa', state: 'TX' }],
  listing_type: 'sale',
  price: { max: 300000 },
  mentioned_protected_characteristics: []
}

describe('tool list', () => {
  it('lists the three read-only tools with schemas and structured descriptions', async () => {
    const client = await connect()
    try {
      const { tools } = await client.listTools()
      expect(tools.map(t => t.name).sort()).toEqual(['estimate_payment', 'get_home_details', 'search_homes'])
      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(true)
        expect(tool.annotations?.destructiveHint).toBe(false)
        expect(tool.outputSchema?.type).toBe('object')
        for (const section of ['WHEN TO USE', 'WHEN NOT TO USE', 'RETURNS', 'KEY RULES', 'COMMON FOLLOW-UPS', 'EXAMPLES']) {
          expect(tool.description).toContain(section)
        }
      }
      const searchTool = tools.find(t => t.name === 'search_homes')
      expect(searchTool?.inputSchema.required).toEqual(expect.arrayContaining(['locations', 'listing_type', 'mentioned_protected_characteristics']))
      expect(searchTool?.outputSchema?.properties).toHaveProperty('funnel')
      expect(searchTool?.outputSchema?.properties).toHaveProperty('criteria_report')
    } finally {
      await client.close()
    }
  })
})

describe('search_homes', () => {
  it('a five-criteria search with soft criteria is never empty and carries a funnel and a report', async () => {
    const { out, meta } = await search(seattleFive)
    expect(out.status).toBe('ok')
    expect(out.synthetic_data).toBe(true)
    expect(out.notices?.[0]).toMatch(/made up/)
    expect(out.homes?.length).toBeGreaterThan(0)
    expect(out.total_found).toBeGreaterThan(0)
    // Hard filters in their fixed order, then a count per scored criterion.
    expect(out.funnel?.hard.map(s => s.id)).toEqual(['location', 'price', 'bedrooms', 'year_built'])
    expect(out.funnel?.soft.map(s => s.id)).toEqual(['near:park', 'quiet_street'])
    for (const soft of out.funnel?.soft ?? []) {
      expect(soft.met + soft.not_met + soft.unknown).toBe(out.total_found)
    }
    expect(out.criteria_report?.applied.map(a => a.id)).toEqual(['location', 'price', 'bedrooms', 'year_built'])
    expect(out.criteria_report?.scored.map(s => s.id)).toEqual(['near:park', 'quiet_street'])
    expect(out.criteria_report?.unverified).toEqual([expect.objectContaining({ id: 'other:1', label: 'pool' })])
    expect(out.applied_filters?.lines).toContain('Not verified: pool')
    // Every returned home meets every hard filter.
    for (const h of out.homes ?? []) {
      expect(h.city).toBe('Seattle')
      expect(h.price).toBeLessThanOrEqual(1200000)
      expect(h.bedrooms).toBeGreaterThanOrEqual(3)
      expect(h.year_built).toBeGreaterThanOrEqual(2000)
      expect(h.distances[0]?.kind).toBe('park')
    }
    // Widget-only data is in _meta, one entry per returned home, and not in the model-facing output.
    const widget = meta?.[WIDGET_META_KEY] as SearchWidgetMeta
    expect(widget.homes.map(h => h.id)).toEqual(out.homes?.map(h => h.id))
    expect(widget.homes[0]).toHaveProperty('image')
    expect(JSON.stringify(out)).not.toContain('image')
  })

  it('two unrelated searches in a row share nothing', async () => {
    const client = await connect()
    let first: SearchHomesToolOutput
    let second: SearchHomesToolOutput
    try {
      // Same connection, back to back: the strongest chance for state to leak.
      first = (await client.callTool({ name: 'search_homes', arguments: seattleFive as Record<string, unknown> })).structuredContent as SearchHomesToolOutput
      second = (await client.callTool({ name: 'search_homes', arguments: marfa as Record<string, unknown> })).structuredContent as SearchHomesToolOutput
    } finally {
      await client.close()
    }
    expect(first.status).toBe('ok')
    expect(second.status).toBe('ok')
    expect(second.homes?.length).toBeGreaterThan(0)
    expect(second.homes?.every(h => h.city === 'Marfa' && (h.price ?? 0) <= 300000)).toBe(true)
    const firstIds = new Set(first.homes?.map(h => h.id))
    expect(second.homes?.some(h => firstIds.has(h.id))).toBe(false)
    // Nothing of the Seattle search reaches the Marfa one.
    expect(second.criteria_report?.applied.map(a => a.id)).toEqual(['location', 'price'])
    expect(second.criteria_report?.scored).toEqual([])
    expect(second.criteria_report?.unverified).toEqual([])
    expect(second.funnel?.soft).toEqual([])
    const lines = (second.applied_filters?.lines ?? []).join('\n')
    for (const leaked of ['Seattle', 'bedroom', '2000', 'park', 'quiet', 'pool', '1,200,000']) expect(lines).not.toContain(leaked)
    expect(second.homes?.every(h => h.distances.length === 0 && h.quiet_street === null)).toBe(true)
    // And the Marfa result is exactly what a fresh connection gets.
    const fresh = await search(marfa)
    expect(fresh.out).toEqual(second)
  })

  it('keeps nice-to-haves as ranking only and labels stretch-price homes', async () => {
    const strict = await search({
      locations: [{ city: 'Austin', state: 'TX' }],
      listing_type: 'sale',
      bedrooms: { min: 3 },
      price: { max: 400000 },
      mentioned_protected_characteristics: []
    })
    const withNice = await search({
      locations: [{ city: 'Austin', state: 'TX' }],
      listing_type: 'sale',
      bedrooms: { min: 3 },
      price: { max: 400000 },
      price_stretch_max: 500000,
      nice_to_have: { year_built: { min: 2010 }, near: [{ kind: 'grocery', max_miles: 0.5 }], quiet_street: true, other_criteria: ['pool'] },
      mentioned_protected_characteristics: [],
      limit: 50
    })
    // The stretch ceiling can only add homes; preferences remove none.
    expect(withNice.out.total_found).toBeGreaterThanOrEqual(strict.out.total_found ?? 0)
    expect(withNice.out.funnel?.soft.map(s => s.id)).toEqual(['nice:year_built', 'nice:near:grocery', 'nice:quiet_street'])
    const stretch = withNice.out.homes?.filter(h => h.stretch_price) ?? []
    expect(stretch.length).toBeGreaterThan(0)
    expect(stretch.every(h => (h.price ?? 0) > 400000 && (h.price ?? 0) <= 500000)).toBe(true)
    expect(stretch.every(h => h.why.includes('stretch'))).toBe(true)
  })

  it('runs a rental search', async () => {
    const { out } = await search({
      locations: [{ city: 'Denver', state: 'CO' }],
      listing_type: 'rent',
      bedrooms: { min: 2 },
      price: { max: 2500 },
      near: [{ kind: 'transit_stop', max_miles: 0.5 }],
      mentioned_protected_characteristics: []
    })
    expect(out.status).toBe('ok')
    expect(out.homes?.length).toBeGreaterThan(0)
    expect(out.homes?.every(h => (h.bedrooms ?? 0) >= 2 && (h.price ?? 0) <= 2500)).toBe(true)
    expect(out.homes?.[0]?.why).toContain('/mo')
  })

  it('covers several nearby towns with one area and keeps homes by distance, not mailing city', async () => {
    const { out, meta } = await search({
      locations: [
        { city: 'Hamilton', state: 'NJ', county: 'Mercer' },
        { city: 'Lawrence', state: 'NJ', county: 'Mercer' },
        { city: 'Ewing', state: 'NJ' }
      ],
      listing_type: 'sale',
      bedrooms: { min: 2, max: 3 },
      mentioned_protected_characteristics: [],
      limit: 50
    })
    expect(out.status).toBe('ok')
    expect(out.homes?.length).toBeGreaterThan(0)
    expect(out.funnel?.hard[0]?.label).toContain('Mercer County')
    // The source searched a wider circle; keeping homes in the named towns happened on this server.
    expect(out.funnel?.hard[0]?.ran_at).toBe('local')
    expect(out.applied_filters?.lines.find(l => l.startsWith('Filter (by this server): within')))
      .toMatch(/^Filter \(by this server\): within [\d.]+ mi of Hamilton township, Mercer County, NJ, within [\d.]+ mi of Lawrence township, Mercer County, NJ or within [\d.]+ mi of Ewing township, Mercer County, NJ$/)
    expect(out.notices?.some(n => /not by city limits/.test(n))).toBe(true)
    // Listings carry mailing cities such as Lawrenceville and Trenton.
    expect(new Set(out.homes?.map(h => h.city)).size).toBeGreaterThan(1)
    const widget = meta?.[WIDGET_META_KEY] as SearchWidgetMeta
    expect(widget.areas).toHaveLength(3)
  })

  it('asks which town is meant instead of guessing, and fetches nothing', async () => {
    const { out } = await search({
      locations: [{ city: 'Hamilton', state: 'NJ' }, { city: 'Ewing', state: 'NJ' }],
      listing_type: 'sale',
      mentioned_protected_characteristics: []
    })
    expect(out.status).toBe('needs_clarification')
    expect(out.reason).toBe('location')
    expect(out.homes).toBeUndefined()
    const hamilton = out.location_problems?.[0]
    expect(hamilton?.problem).toBe('ambiguous')
    expect(hamilton?.candidates.map(c => c.county)).toEqual(expect.arrayContaining(['Mercer', 'Atlantic']))
  })

  it('refuses a search steered by a protected characteristic, with a message to relay', async () => {
    const { out } = await search({ ...marfa, mentioned_protected_characteristics: ['religion of the neighbors'] })
    expect(out.status).toBe('refused')
    expect(out.reason).toBe('protected_characteristic')
    expect(out.message).toMatch(/can't/)
    expect(out.homes).toBeUndefined()
    expect(out.funnel).toBeUndefined()
  })

  it('refuses steering written only as free text, even with the protected list left empty', async () => {
    for (const text of ['mostly white neighborhood', 'no families with kids']) {
      for (const args of [{ ...marfa, other_criteria: [text] }, { ...marfa, nice_to_have: { other_criteria: [text] } }]) {
        const { out } = await search(args)
        expect(out.status, text).toBe('refused')
        expect(out.reason, text).toBe('protected_characteristic')
        expect(out.homes, text).toBeUndefined()
        expect(out.applied_filters, text).toBeUndefined()
      }
    }
  })

  it('still searches lawful requests that mention a protected word or the household', async () => {
    for (const text of ['wheelchair accessible', '55+ community', 'near a church', 'near White Center', '3 adults, no kids']) {
      const { out } = await search({ ...marfa, other_criteria: [text] })
      expect(out.status, text).toBe('ok')
      expect(out.homes?.length, text).toBeGreaterThan(0)
    }
  })

  it('searches past crime and safety wording, reports it as not verified, and asks about "family-friendly"', async () => {
    const crime = await search({ ...marfa, other_criteria: ['low crime neighborhood'] })
    expect(crime.out.status).toBe('ok')
    expect(crime.out.reason).toBeUndefined()
    expect(crime.out.homes?.length).toBeGreaterThan(0)
    const safety = crime.out.criteria_report?.unverified.find(u => u.label === 'low crime neighborhood')
    expect(safety).toMatchObject({ id: 'other:1', preference: false, reason: SAFETY_UNVERIFIED_REASON })
    expect(safety?.reason).toMatch(/no crime data.*police/s)
    expect(crime.out.applied_filters?.lines).toContain('Not verified: low crime neighborhood')
    const plain = await search(marfa)
    expect(crime.out.total_found).toBe(plain.out.total_found)
    const family = await search({ ...marfa, other_criteria: ['family-friendly area'] })
    expect(family.out.status).toBe('needs_clarification')
    expect(family.out.reason).toBe('family_suitability')
    expect(family.out.message).toMatch(/bedrooms/)
  })

  it('searches normally when household facts are only context', async () => {
    // "3 adults" and a VA loan are context, not steering: the model sends no protected trait.
    const { out } = await search({
      locations: [{ city: 'Boise', state: 'ID' }],
      listing_type: 'sale',
      bedrooms: { min: 3 },
      other_criteria: ['walk-in shower', 'trailer parking'],
      mentioned_protected_characteristics: []
    })
    expect(out.status).toBe('ok')
    expect(out.homes?.length).toBeGreaterThan(0)
    expect(out.criteria_report?.unverified.map(u => u.label)).toEqual(['walk-in shower', 'trailer parking'])
  })

  it('rejects invalid arguments with a readable error', async () => {
    const r = await call('search_homes', { locations: [{ city: 'Austin' }], listing_type: 'sale', mentioned_protected_characteristics: [] })
    expect(r.isError).toBe(true)
  })
})

describe('get_home_details', () => {
  it('returns every field, price history and nearby places for a home from search results', async () => {
    const { out: found } = await search(seattleFive)
    const id = found.homes?.[0]?.id as string
    const { out, meta } = await call<GetHomeDetailsOutput>('get_home_details', { id })
    expect(out.status).toBe('ok')
    expect(out.synthetic_data).toBe(true)
    expect(out.home?.id).toBe(id)
    expect(out.home?.price_history.length).toBeGreaterThan(0)
    expect(out.home?.listing_agent?.email).toMatch(/@example\.com$/)
    expect(out.home?.nearby.map(n => n.kind)).toEqual(['park', 'grocery', 'transit_stop', 'school'])
    expect(meta?.[WIDGET_META_KEY]).toMatchObject({ view: 'details' })
  })

  it('says not found for an unknown id without spending anything', async () => {
    const { out } = await call<GetHomeDetailsOutput>('get_home_details', { id: 'no-such-home' })
    expect(out.status).toBe('not_found')
    expect(out.message).toMatch(/search_homes/)
  })
})

describe('estimate_payment', () => {
  it('adds up the monthly cost and lists its assumptions', async () => {
    const { out } = await call<EstimatePaymentOutput>('estimate_payment', { price: 400000, interest_rate_percent: 6, hoa_monthly: 100 })
    expect(out.down_payment).toBe(80000)
    expect(out.loan_amount).toBe(320000)
    expect(out.principal_and_interest).toBe(1919)
    expect(out.property_tax).toBe(367)
    expect(out.home_insurance).toBe(167)
    expect(out.mortgage_insurance).toBe(0)
    expect(out.monthly_total).toBe(1919 + 367 + 167 + 100)
    expect(out.assumptions.join(' ')).toMatch(/30-year/)
  })
})
