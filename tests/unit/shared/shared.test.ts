// The shared distance and name helpers, and the old import paths that re-export them.
import { describe, expect, it } from 'vitest'
import { cityKey } from '../../../src/core/criteria.js'
import { milesBetween as coreMilesBetween } from '../../../src/core/geo.js'
import { haversineMiles as enrichHaversine } from '../../../src/enrich/geo.js'
import { haversineMiles as placesHaversine } from '../../../src/places/geo.js'
import { QUERY_TYPE_WORDS as placesQueryTypeWords, normalizeName as placesNormalizeName } from '../../../src/places/normalize.js'
import { EARTH_RADIUS_MILES, haversineMiles, milesBetween } from '../../../src/shared/geo.js'
import { QUERY_TYPE_WORDS, normalizeName, withoutTownTypeWord } from '../../../src/shared/names.js'

describe('shared geo', () => {
  it('uses one radius and one formula behind every import path', () => {
    expect(EARTH_RADIUS_MILES).toBe(3958.8)
    const a = { lat: 30.2649, lon: -97.7472 }
    const b = { lat: 32.7767, lon: -96.797 }
    const d = haversineMiles(a, b)
    expect(milesBetween(a.lat, a.lon, b.lat, b.lon)).toBe(d)
    expect(coreMilesBetween(a.lat, a.lon, b.lat, b.lon)).toBe(d)
    expect(placesHaversine(a, b)).toBe(d)
    expect(enrichHaversine(a, b)).toBe(d)
    // A quarter of the way round the equator.
    expect(milesBetween(0, 0, 0, 90)).toBeCloseTo((Math.PI / 2) * 3958.8, 6)
  })
})

describe('shared names', () => {
  it('gives the town list and the town tag the same key', () => {
    expect(cityKey).toBe(normalizeName)
    expect(placesNormalizeName).toBe(normalizeName)
    expect(placesQueryTypeWords).toBe(QUERY_TYPE_WORDS)
  })

  it('treats a period as a word break, so "St.Louis" is "saint louis"', () => {
    expect(normalizeName('St.Louis')).toBe('saint louis')
    expect(normalizeName('St. Louis')).toBe('saint louis')
    expect(normalizeName('Ft.Worth')).toBe('fort worth')
  })

  it('drops one trailing spelled-out type word', () => {
    expect(withoutTownTypeWord('boise city')).toBe('boise')
    expect(withoutTownTypeWord('clinton charter township')).toBe('clinton')
    expect(withoutTownTypeWord('hamilton township')).toBe('hamilton')
    expect(withoutTownTypeWord('city')).toBe('city')
    expect(withoutTownTypeWord('hamilton twp')).toBe('hamilton twp')
    expect(withoutTownTypeWord('georgetown')).toBe('georgetown')
  })
})
