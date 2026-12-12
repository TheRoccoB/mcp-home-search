// The funnel on the synthetic fixtures: the listings source gets only location and price, so every
// other hard filter runs here and the fixtures hold homes that each of them removes.
import { describe, expect, it } from 'vitest'
import type { SearchHomesInput } from '../../../src/core/index.js'
import { fixtureServices, searchHomes } from '../../../src/search/index.js'

const services = fixtureServices()

const every: Omit<SearchHomesInput, 'locations' | 'listing_type'> = {
  property_types: ['Single Family', 'Condo', 'Townhouse'],
  bedrooms: { min: 2 },
  bathrooms: { min: 1.5 },
  square_feet: { min: 900 },
  lot_size: { min: 3000 },
  year_built: { min: 1960 },
  days_on_market: { max: 60 },
  max_hoa: 100,
  mentioned_protected_characteristics: []
}

describe('funnel on the fixtures', () => {
  it('runs every hard filter but location and price on this server, and each removes homes', async () => {
    const out = (await searchHomes(services, {
      locations: [{ city: 'Austin', state: 'TX' }],
      listing_type: 'sale',
      price: { max: 900000 },
      ...every
    })).structuredContent
    expect(out.status).toBe('ok')
    const steps = out.funnel!.hard
    expect(steps.map(s => [s.id, s.ran_at])).toEqual([
      ['location', 'rentcast'],
      ['property_types', 'local'],
      ['price', 'rentcast'],
      ['bedrooms', 'local'],
      ['bathrooms', 'local'],
      ['square_feet', 'local'],
      ['lot_size', 'local'],
      ['year_built', 'local'],
      ['days_on_market', 'local'],
      ['max_hoa', 'local']
    ])
    expect(out.applied_filters?.lines).toContain('Filter (by this server): 2+ bedrooms')
  })

  it('has homes that each local filter removes on its own, in a for-sale and a rental area', async () => {
    for (const [city, state, listingType] of [['Austin', 'TX', 'sale'], ['Denver', 'CO', 'rent']] as const) {
      for (const [field, value] of Object.entries(every)) {
        if (field === 'mentioned_protected_characteristics') continue
        if (field === 'max_hoa' && listingType === 'rent') continue // rentals carry no HOA fee
        const out = (await searchHomes(services, {
          locations: [{ city, state }],
          listing_type: listingType,
          mentioned_protected_characteristics: [],
          [field]: value
        })).structuredContent
        const step = out.funnel?.hard.find(s => s.id === field)
        expect(step?.ran_at, `${city} ${field}`).toBe('local')
        expect(step?.removed, `${city} ${field}`).toBeGreaterThan(0)
        expect(step?.missing_removed, `${city} ${field}`).toBeLessThanOrEqual(step?.removed ?? 0)
      }
    }
  })

  it('removes homes by location on this server when towns are searched with a wider circle', async () => {
    const out = (await searchHomes(services, {
      locations: [
        { city: 'Hamilton', state: 'NJ', county: 'Mercer' },
        { city: 'Lawrence', state: 'NJ', county: 'Mercer' },
        { city: 'Ewing', state: 'NJ' }
      ],
      listing_type: 'sale',
      mentioned_protected_characteristics: []
    })).structuredContent
    expect(out.funnel?.hard[0]).toMatchObject({ id: 'location', ran_at: 'local' })
    expect(out.funnel?.hard[0]?.removed).toBeGreaterThan(0)
  })
})
