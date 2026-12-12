import { describe, expect, it } from 'vitest'
import { formatFilter, normalizeQuery, queryKey, toSearchParams } from '../../src/rentcast/query.js'

describe('RentCast query building', () => {
  it('always sends limit and status, and keeps city case', () => {
    const q = normalizeQuery({ kind: 'sale', location: { kind: 'city', city: 'Austin', state: 'tx' } })
    expect(toSearchParams(q).toString()).toBe('city=Austin&state=TX&status=Active&limit=500')
    expect(queryKey(q)).toBe('/v1/listings/sale?city=Austin&state=TX&status=Active&limit=500')
  })

  it('writes ranges with * for open ends and lists with |', () => {
    expect(formatFilter({ min: 3 })).toBe('3:*')
    expect(formatFilter({ max: 500000 })).toBe('*:500000')
    expect(formatFilter({ min: 2, max: 4 })).toBe('2:4')
    expect(formatFilter({ min: 3, max: 3 })).toBe('3')
    expect(formatFilter({ values: [3, 1, 2] })).toBe('3|1|2')
    const q = normalizeQuery({
      kind: 'sale',
      location: { kind: 'zip', zipCode: '78704' },
      propertyTypes: ['Townhouse', 'Condo', 'Condo'],
      price: { max: 500000 },
      bedrooms: { values: [3, 2] },
      bathrooms: { min: 1.5 },
      yearBuilt: { min: 2000 },
      daysOld: { max: 30 },
      limit: 50,
      offset: 100
    })
    expect(Object.fromEntries(toSearchParams(q))).toEqual({
      zipCode: '78704',
      propertyType: 'Condo|Townhouse',
      price: '*:500000',
      bedrooms: '2|3',
      bathrooms: '1.5:*',
      yearBuilt: '2000:*',
      daysOld: '1:30',
      status: 'Active',
      limit: '50',
      offset: '100'
    })
  })

  it('sends a radius search with rounded coordinates', () => {
    const q = normalizeQuery({
      kind: 'rental',
      location: { kind: 'radius', latitude: 40.2580123, longitude: -74.73600009, radiusMiles: 9.999 }
    })
    expect(toSearchParams(q).toString())
      .toBe('latitude=40.258&longitude=-74.736&radius=10&status=Active&limit=500')
    expect(queryKey(q).startsWith('/v1/listings/rental/long-term?')).toBe(true)
  })

  it('gives equivalent queries the same key', () => {
    const a = normalizeQuery({ kind: 'sale', location: { kind: 'city', city: 'Boise', state: 'ID' }, propertyTypes: ['Condo', 'Single Family'], bedrooms: { values: [2, 3] } })
    const b = normalizeQuery({ kind: 'sale', location: { kind: 'city', city: 'Boise', state: 'id' }, propertyTypes: ['Single Family', 'Condo'], bedrooms: { values: [3, 2, 3] }, limit: 500, status: 'Active' })
    expect(queryKey(a)).toBe(queryKey(b))
  })

  it('rejects what RentCast would not accept', () => {
    const loc = { kind: 'city', city: 'Austin', state: 'TX' } as const
    expect(() => normalizeQuery({ kind: 'sale', location: loc, limit: 501 })).toThrow()
    expect(() => normalizeQuery({ kind: 'sale', location: loc, limit: 0 })).toThrow()
    expect(() => normalizeQuery({ kind: 'sale', location: { kind: 'radius', latitude: 1, longitude: 1, radiusMiles: 101 } })).toThrow()
    expect(() => normalizeQuery({ kind: 'sale', location: { kind: 'city', city: 'Austin', state: 'Texas' } })).toThrow()
    expect(() => normalizeQuery({ kind: 'sale', location: { kind: 'zip', zipCode: '7870' } })).toThrow()
    expect(() => normalizeQuery({ kind: 'sale', location: loc, price: { min: 5, max: 1 } })).toThrow()
    expect(() => normalizeQuery({ kind: 'rental', location: loc, propertyTypes: ['Land'] })).toThrow(/not a rental property type/)
  })
})
