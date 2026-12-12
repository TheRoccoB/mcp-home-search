import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  SearchHomesInputSchema,
  SearchHomesOutputSchema,
  type SearchHomesInput
} from '../../../src/core/index.js'

const base: SearchHomesInput = {
  locations: [{ city: 'Austin', state: 'TX' }],
  listing_type: 'sale',
  mentioned_protected_characteristics: []
}

function issues(input: unknown): string[] {
  const result = SearchHomesInputSchema.safeParse(input)
  return result.success ? [] : result.error.issues.map(i => i.message)
}

describe('SearchHomesInputSchema', () => {
  it('accepts a minimal search', () => {
    expect(issues(base)).toEqual([])
  })

  it('accepts the full set of fields', () => {
    const full: SearchHomesInput = {
      ...base,
      locations: [
        { city: 'Hamilton', state: 'NJ' },
        { zip_code: '08648' },
        { latitude: 40.27, longitude: -74.78, radius_miles: 10 }
      ],
      price: { min: 200000, max: 420000 },
      price_stretch_max: 500000,
      bedrooms: { min: 2, max: 3 },
      bathrooms: { min: 1.5 },
      square_feet: { min: 1200 },
      lot_size: { min: 5000 },
      year_built: { min: 1990 },
      days_on_market: { max: 60 },
      property_types: ['Single Family', 'Townhouse'],
      max_hoa: 300,
      near: [{ kind: 'park', max_miles: 0.5 }],
      quiet_street: true,
      nice_to_have: { other_criteria: ['pool'], near: [{ kind: 'grocery', max_miles: 1 }], bedrooms: { min: 3 } },
      other_criteria: ['basement'],
      sort: 'price_asc',
      limit: 20
    }
    expect(issues(full)).toEqual([])
  })

  it('requires mentioned_protected_characteristics, even when empty', () => {
    const { mentioned_protected_characteristics: _omit, ...rest } = base
    expect(issues(rest).length).toBeGreaterThan(0)
  })

  it('rejects fields it does not know, so they are not dropped silently', () => {
    expect(issues({ ...base, pool: true }).length).toBeGreaterThan(0)
    expect(issues({ ...base, nice_to_have: { pool: true } }).length).toBeGreaterThan(0)
  })

  it('checks each location form', () => {
    expect(issues({ ...base, locations: [{ city: 'Austin' }] })).toContain('City and state go together, e.g. city "Austin", state "TX".')
    expect(issues({ ...base, locations: [{ latitude: 30, longitude: -97 }] })).toContain('A latitude and longitude search needs radius_miles.')
    expect(issues({ ...base, locations: [{ city: 'Austin', state: 'TX', zip_code: '78704' }] }).length).toBeGreaterThan(0)
    expect(issues({ ...base, locations: [{}] }).length).toBeGreaterThan(0)
    expect(issues({ ...base, locations: [{ city: 'Austin', state: 'Texas' }] }).length).toBeGreaterThan(0)
    expect(issues({ ...base, locations: [{ zip_code: '78704', radius_miles: 101 }] }).length).toBeGreaterThan(0)
    expect(issues({ ...base, locations: [] }).length).toBeGreaterThan(0)
    expect(issues({ ...base, locations: [{ zip_code: '1' }, { zip_code: '2' }, { zip_code: '3' }, { zip_code: '4' }] }).length).toBeGreaterThan(0)
  })

  it('checks ranges', () => {
    expect(issues({ ...base, bedrooms: { min: 4, max: 2 } })).toContain('min must not be greater than max.')
    expect(issues({ ...base, bedrooms: {} }).length).toBeGreaterThan(0)
    expect(issues({ ...base, bedrooms: { min: 2.5 } }).length).toBeGreaterThan(0)
    expect(issues({ ...base, bathrooms: { min: 2.5 } })).toEqual([])
  })

  it('needs price.max below price_stretch_max', () => {
    expect(issues({ ...base, price_stretch_max: 500000 })).toContain('price_stretch_max needs price.max as the normal ceiling.')
    expect(issues({ ...base, price: { max: 500000 }, price_stretch_max: 450000 })).toContain('price_stretch_max must be above price.max.')
    expect(issues({ ...base, price: { max: 400000 }, price_stretch_max: 500000 })).toEqual([])
  })

  it('converts to JSON Schema with descriptions, as the MCP SDK does', () => {
    const json = z.toJSONSchema(SearchHomesInputSchema, { io: 'input' }) as {
      required: string[]
      properties: Record<string, { description?: string }>
      additionalProperties: boolean
    }
    expect(json.required).toEqual(expect.arrayContaining(['locations', 'listing_type', 'mentioned_protected_characteristics']))
    expect(json.additionalProperties).toBe(false)
    for (const [name, prop] of Object.entries(json.properties)) {
      expect(prop.description, `${name} has a description`).toBeTruthy()
    }
    expect(() => z.toJSONSchema(SearchHomesOutputSchema, { io: 'output' })).not.toThrow()
  })
})
