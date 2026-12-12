import { describe, expect, it } from 'vitest'
import { DEFAULT_LIMIT, normalizeCriteria } from '../../../src/core/index.js'

describe('normalizeCriteria', () => {
  const messy = {
    locations: [{ city: '  Boise ', state: 'id' }, { city: 'Boise', state: 'ID' }],
    listing_type: 'rent' as const,
    property_types: ['Condo' as const, 'Condo' as const],
    near: [{ kind: 'park' as const, max_miles: 1 }, { kind: 'school' as const, max_miles: 2 }, { kind: 'park' as const, max_miles: 0.5 }],
    quiet_street: false,
    other_criteria: ['Pool', 'pool ', 'garage'],
    nice_to_have: { quiet_street: false },
    mentioned_protected_characteristics: []
  }

  it('makes spelling canonical, drops duplicates and fills defaults', () => {
    const n = normalizeCriteria(messy)
    expect(n.locations).toEqual([{ city: 'Boise', state: 'ID' }])
    expect(n.property_types).toEqual(['Condo'])
    expect(n.near).toEqual([{ kind: 'park', max_miles: 0.5 }, { kind: 'school', max_miles: 2 }])
    expect(n.other_criteria).toEqual(['Pool', 'garage'])
    expect('quiet_street' in n).toBe(false)
    expect('nice_to_have' in n).toBe(false)
    expect(n.sort).toBe('best_match')
    expect(n.limit).toBe(DEFAULT_LIMIT)
  })

  it('is idempotent and does not change its input', () => {
    const copy = structuredClone(messy)
    const once = normalizeCriteria(messy)
    expect(normalizeCriteria(once)).toEqual(once)
    expect(messy).toEqual(copy)
  })

  it('throws on invalid input', () => {
    expect(() => normalizeCriteria({ ...messy, locations: [] })).toThrow()
  })
})
