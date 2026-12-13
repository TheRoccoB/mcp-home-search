// The planner hands the named towns to the core only when every location is a town matched by
// distance; search_homes then tags homes listed in a nearby city and drops homes listed in another
// state. Synthetic fixtures (Mercer County, NJ), no network.
import { describe, expect, it } from 'vitest'
import type { SearchHomesInput } from '../../../src/core/index.js'
import { fixtureServices, planLocations, searchHomes } from '../../../src/search/index.js'
import type { UsageLog } from '../../../src/stats/index.js'

const mercer = {
  locations: [{ city: 'Hamilton', state: 'NJ', county: 'Mercer' }, { city: 'Lawrence', state: 'NJ', county: 'Mercer' }, { city: 'Ewing', state: 'NJ' }],
  listing_type: 'sale',
  limit: 50,
  mentioned_protected_characteristics: []
} as unknown as SearchHomesInput

describe('planLocations: named towns', () => {
  it('names every town of a several-town search, with its centre and state', () => {
    const plan = planLocations([{ city: 'Berkeley', state: 'CA' }, { city: 'Albany', state: 'CA' }, { city: 'El Cerrito', state: 'CA' }])
    if (plan.status !== 'planned') throw new Error(plan.message)
    expect(plan.namedTowns?.map(t => [t.name, t.state])).toEqual([['Berkeley', 'CA'], ['Albany', 'CA'], ['El Cerrito', 'CA']])
    expect(plan.namedTowns?.[0]?.latitude).toBeCloseTo(37.866, 2)
  })

  it('names one town given with a county', () => {
    const plan = planLocations([{ city: 'Hamilton', state: 'NJ', county: 'Mercer' }])
    if (plan.status !== 'planned') throw new Error(plan.message)
    expect(plan.namedTowns?.map(t => t.name)).toEqual(['Hamilton'])
  })

  it('names none for one city on its own (a city request), a ZIP, a point, or a town with a radius', () => {
    const plans = [
      planLocations([{ city: 'Seattle', state: 'WA' }]),
      planLocations([{ city: 'Hamilton', state: 'NJ', county: 'Mercer' }, { zip_code: '08648' }]),
      planLocations([{ city: 'Ewing', state: 'NJ' }, { latitude: 40.2, longitude: -74.7, radius_miles: 3 }]),
      planLocations([{ city: 'Ewing', state: 'NJ', radius_miles: 5 }, { city: 'Hamilton', state: 'NJ', county: 'Mercer' }])
    ]
    for (const plan of plans) {
      if (plan.status !== 'planned') throw new Error(plan.message)
      expect(plan).not.toHaveProperty('namedTowns')
    }
  })
})

describe('search_homes over named towns', () => {
  it('drops the homes listed in Pennsylvania in a New Jersey search, as its own funnel step', async () => {
    const services = fixtureServices()
    try {
      const sc = (await searchHomes(services, mercer)).structuredContent
      const step = sc.funnel!.hard.find(s => s.id === 'listing_state')!
      expect(step).toMatchObject({ label: 'listed in NJ', removed: 3 })
      expect(sc.homes!.some(h => h.state === 'PA')).toBe(false)
    } finally {
      services.close()
    }
  })

  it('keeps homes listed under a postal name (Lawrenceville for Lawrence Township) and tags them as listed there', async () => {
    const services = fixtureServices()
    try {
      const sc = (await searchHomes(services, mercer)).structuredContent
      const lawrenceville = sc.homes!.filter(h => h.city === 'Lawrenceville')
      expect(lawrenceville.length).toBeGreaterThan(0)
      for (const h of lawrenceville) {
        expect(h.outside_named_towns).toMatchObject({ listed_city: 'Lawrenceville', nearest_town: 'Lawrence' })
        expect(h.outside_named_towns?.miles).toBeGreaterThan(0)
      }
      for (const h of sc.homes!.filter(x => ['Hamilton', 'Lawrence', 'Ewing'].includes(x.city ?? ''))) expect(h).not.toHaveProperty('outside_named_towns')
      const tagged = sc.homes!.filter(h => h.outside_named_towns).length
      const m = /^(\d+) homes for sale matched every filter: (\d+) listed in Hamilton, Lawrence or Ewing, (\d+) listed in nearby cities\. The top 50 are shown\.$/.exec(sc.summary ?? '')
      expect(m).not.toBeNull()
      expect(Number(m![1])).toBe(sc.total_found)
      expect(Number(m![2]) + Number(m![3])).toBe(sc.total_found)
      expect(Number(m![3])).toBeGreaterThanOrEqual(tagged)
      expect(sc.summary_instruction).toMatch(/outside_named_towns/)
      // Ranked: every untagged home before every tagged one (no scored criteria, so scores tie).
      const flags = sc.homes!.map(h => h.outside_named_towns ? 1 : 0)
      expect(flags).toEqual([...flags].sort())
    } finally {
      services.close()
    }
  })

  it('records a search where the listings service answered nothing as its own outcome, not "ok"', async () => {
    const services = fixtureServices()
    const recorded: string[] = []
    const failing = {
      ...services,
      usage: { record: (u: { outcome: string }) => recorded.push(u.outcome) } as unknown as UsageLog,
      listings: { search: async (q: never) => ({ query: q, queryKey: 'x', listings: [], source: 'none' as const, dataAsOf: null, fullPage: false, totalCount: null, refused: null, error: 'timed out', budget: null }) }
    }
    try {
      const sc = (await searchHomes(failing, mercer)).structuredContent
      expect(sc.status).toBe('listings_unavailable')
      expect(recorded).toEqual(['listings_unavailable'])
    } finally {
      services.close()
    }
  })
})
