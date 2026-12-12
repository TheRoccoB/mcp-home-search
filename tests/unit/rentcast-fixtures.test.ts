import { describe, expect, it } from 'vitest'
import { FixtureListingSource, loadFixtures } from '../../src/rentcast/fixtures.js'
import { FIXTURE_PLAN } from '../../src/rentcast/plan.js'
import { RENTAL_PROPERTY_TYPES, SALE_PROPERTY_TYPES } from '../../src/rentcast/schema.js'

const fixtures = loadFixtures()
const source = new FixtureListingSource(fixtures)

describe('RentCast fixtures', () => {
  it('has one valid file per planned query', () => {
    expect(fixtures.map(f => f.name).sort()).toEqual(FIXTURE_PLAN.map(p => p.name).sort())
  })

  for (const fixture of fixtures) {
    describe(fixture.name, () => {
      const body = fixture.response.body

      it('is labelled synthetic or holds no contact details', () => {
        if (fixture.synthetic) {
          expect(fixture.description).toMatch(/^SYNTHETIC/)
          expect(body.length).toBeGreaterThanOrEqual(40)
          expect(body.length).toBeLessThanOrEqual(80)
        }
        for (const l of body) {
          for (const contact of [l.listingAgent, l.listingOffice, l.builder]) {
            if (contact?.email) expect(contact.email).toMatch(/@example\.com$/)
            if (contact?.website) expect(contact.website).toMatch(/^https:\/\/example\.com/)
            if (contact?.phone) expect(contact.phone).toMatch(/^\d{3}55501\d{2}$/)
          }
          if (fixture.synthetic) expect(l.mlsName ?? 'SyntheticMLS').toBe('SyntheticMLS')
        }
      })

      it('follows the documented listing schema', () => {
        const ids = new Set<string>()
        const allowedTypes: readonly string[] = fixture.kind === 'rental' ? RENTAL_PROPERTY_TYPES : SALE_PROPERTY_TYPES
        for (const l of body) {
          expect(ids.has(l.id)).toBe(false)
          ids.add(l.id)
          expect(l.id).toBe(l.formattedAddress?.replace(/ /g, '-'))
          expect(allowedTypes).toContain(l.propertyType)
          expect(['Active', 'Inactive']).toContain(l.status)
          expect(['Standard', 'New Construction', 'Foreclosure', 'Short Sale']).toContain(l.listingType)
          expect(l.state).toMatch(/^[A-Z]{2}$/)
          expect(l.zipCode).toMatch(/^\d{5}$/)
          expect(l.countyFips).toMatch(/^\d{3}$/)
          expect(l.price).toBeGreaterThan(0)
          if (l.builder) expect(l.listingType).toBe('New Construction')
          for (const [date, entry] of Object.entries(l.history ?? {})) {
            expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
            expect(entry.event).toBe(fixture.kind === 'rental' ? 'Rental Listing' : 'Sale Listing')
          }
        }
      })

      it('is answered in full by the fixture source for its own query', async () => {
        const result = await source.search(fixture.query as never)
        expect(result.queryKey).toBe(fixture.queryKey)
        expect(new Set(result.listings.map(l => l.id))).toEqual(new Set(body.map(l => l.id)))
      })
    })
  }
})

describe('FixtureListingSource', () => {
  it('applies RentCast filters locally', async () => {
    const result = await source.search({
      kind: 'sale',
      location: { kind: 'city', city: 'Austin', state: 'TX' },
      propertyTypes: ['Single Family'],
      bedrooms: { min: 3 },
      price: { max: 500_000 }
    })
    expect(result.source).toBe('fixture')
    expect(result.listings.length).toBeGreaterThan(3)
    for (const l of result.listings) {
      expect(l.propertyType).toBe('Single Family')
      expect(l.bedrooms).toBeGreaterThanOrEqual(3)
      expect(l.price).toBeLessThanOrEqual(500_000)
      expect(l.city).toBe('Austin')
    }
  })

  it('treats city as case-sensitive, as RentCast does', async () => {
    const result = await source.search({ kind: 'sale', location: { kind: 'city', city: 'austin', state: 'TX' } })
    expect(result.listings).toEqual([])
  })

  it('finds the New Jersey towns in a radius search, and none of them in a smaller one far away', async () => {
    const result = await source.search({ kind: 'sale', location: { kind: 'radius', latitude: 40.258, longitude: -74.736, radiusMiles: 10 } })
    const cities = new Set(result.listings.map(l => l.city))
    for (const city of ['Hamilton', 'Lawrenceville', 'Ewing']) expect(cities).toContain(city)
    const far = await source.search({ kind: 'sale', location: { kind: 'radius', latitude: 41.5, longitude: -74.7, radiusMiles: 5 } })
    expect(far.listings).toEqual([])
  })

  it('keeps sale and rental listings apart', async () => {
    const rentals = await source.search({ kind: 'rental', location: { kind: 'city', city: 'Denver', state: 'CO' }, price: { max: 2500 } })
    expect(rentals.listings.length).toBeGreaterThan(5)
    for (const l of rentals.listings) expect(l.price).toBeLessThanOrEqual(2500)
    const sales = await source.search({ kind: 'sale', location: { kind: 'city', city: 'Denver', state: 'CO' } })
    expect(sales.listings).toEqual([])
  })

  it('sorts newest first and pages with offset and limit', async () => {
    const all = await source.search({ kind: 'sale', location: { kind: 'city', city: 'Seattle', state: 'WA' } })
    const seen = all.listings.map(l => l.lastSeenDate ?? '')
    expect(seen).toEqual([...seen].sort().reverse())
    const page2 = await source.search({ kind: 'sale', location: { kind: 'city', city: 'Seattle', state: 'WA' }, limit: 10, offset: 10 })
    expect(page2.listings.map(l => l.id)).toEqual(all.listings.slice(10, 20).map(l => l.id))
    expect(page2.fullPage).toBe(true)
    expect(page2.totalCount).toBe(all.listings.length)
  })

  it('covers Marfa homes under $300k', async () => {
    const result = await source.search({ kind: 'sale', location: { kind: 'city', city: 'Marfa', state: 'TX' }, price: { max: 300_000 } })
    expect(result.listings.length).toBeGreaterThan(5)
  })
})
