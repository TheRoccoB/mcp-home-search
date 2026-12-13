import { describe, expect, it } from 'vitest'
import {
  ENRICHMENT_UNAVAILABLE,
  OSM_SOURCE,
  judgeQuiet,
  measureQuietStreet,
  normalizeStreetName,
  streetFromAddress,
  type QuietHomeResult,
  type QuietMeasured
} from '../../../src/enrich/index.js'
import { at, openPlaces, road, roadRow } from './synthetic.js'

const home = (address?: string) => ({ id: 'h', ...at(0), address })
const measured = (r: QuietHomeResult): QuietMeasured => {
  expect(r.status).toBe('measured')
  return r as QuietMeasured
}

describe('street names', () => {
  it('normalizes suffixes and directions', () => {
    expect(normalizeStreetName('South Lamar Boulevard')).toBe('s lamar blvd')
    expect(normalizeStreetName('S. Lamar Blvd')).toBe('s lamar blvd')
    expect(normalizeStreetName('Oak Street')).toBe('oak st')
  })

  it('takes the street from an address line', () => {
    expect(streetFromAddress('1204 W Oak St, Unit 3')).toBe('w oak st')
    expect(streetFromAddress('12B Elm Avenue Apt 4')).toBe('elm ave')
    expect(streetFromAddress('500 Main St #2, Springfield, IL 62701')).toBe('main st')
    expect(streetFromAddress('Cliffside Dr')).toBe('cliffside dr')
    expect(streetFromAddress('')).toBeUndefined()
    expect(streetFromAddress(undefined)).toBeUndefined()
  })
})

describe('judgeQuiet', () => {
  it('scores a home on a residential street far from major roads as quiet', () => {
    const roads = [
      road(1, 'residential', 'Oak Street', 20),
      road(2, 'primary', 'Big Road', 600)
    ]
    const r = measured(judgeQuiet(home('12 Oak St'), roads))
    expect(r.quiet).toBe(true)
    expect(r.road).toMatchObject({ name: 'Oak Street', roadClass: 'residential', matchedBy: 'address' })
    expect(r.nearestMajorRoad).toBeNull() // 600 m is past the quarter mile looked at
    expect(r.why).toMatch(/^on Oak Street \(residential\)/)
  })

  it('does not score a home on a primary road as quiet', () => {
    const roads = [road(1, 'primary', 'Big Road', 15), road(2, 'residential', 'Oak Street', 90)]
    const r = measured(judgeQuiet(home('7 Big Rd'), roads))
    expect(r.quiet).toBe(false)
    expect(r.road.roadClass).toBe('primary')
    expect(r.why).toMatch(/^not quiet: on Big Road \(primary\)/)
  })

  it('uses the address to pick the road on a corner lot', () => {
    // The residential street is nearer, but the address is on the primary road.
    const roads = [road(1, 'residential', 'Oak Street', 15), road(2, 'primary', 'Big Road', -25)]
    expect(measured(judgeQuiet(home('7 Big Road'), roads)).road.matchedBy).toBe('address')
    expect(measured(judgeQuiet(home('7 Big Road'), roads)).quiet).toBe(false)
    // Without an address the nearest road wins.
    expect(measured(judgeQuiet(home(), roads)).road).toMatchObject({ name: 'Oak Street', matchedBy: 'nearest' })
  })

  it('does not score a residential street next to a major road as quiet', () => {
    const roads = [road(1, 'residential', 'Oak Street', 20), road(2, 'secondary', 'Mid Road', 120)]
    const r = measured(judgeQuiet(home('12 Oak St'), roads))
    expect(r.quiet).toBe(false)
    expect(r.why).toMatch(/0\.07 mi from Mid Road \(secondary\)/)
  })

  it('does not score a street within a quarter mile of a motorway as quiet', () => {
    const roads = [road(1, 'residential', 'Oak Street', 20), road(2, 'motorway', 'Interstate 1', 350)]
    const r = measured(judgeQuiet(home('12 Oak St'), roads))
    expect(r.quiet).toBe(false)
    expect(r.nearestMajorRoad).toMatchObject({ roadClass: 'motorway' })
  })

  it('counts a primary road farther than 0.1 mi as fine for a residential street', () => {
    const roads = [road(1, 'residential', 'Oak Street', 20), road(2, 'primary', 'Big Road', 250)]
    const r = measured(judgeQuiet(home('12 Oak St'), roads))
    expect(r.quiet).toBe(true)
    expect(r.nearestMajorRoad).toMatchObject({ name: 'Big Road', miles: 0.16 })
  })

  // Finding 3 of the second review on #5.
  it('does not score an unnamed street next to an unnamed ramp as quiet', () => {
    const roads = [road(1, 'residential', undefined, 20), road(2, 'primary_link', undefined, 100)]
    const r = measured(judgeQuiet(home(), roads))
    expect(r.quiet).toBe(false)
    expect(r.why).toMatch(/0\.06 mi from an unnamed primary link road/)
  })

  it('does not ignore a major road just because it shares the home street\'s name (a frontage road)', () => {
    const roads = [road(1, 'residential', 'Big Road', 20), road(2, 'primary', 'Big Road', 80)]
    const r = measured(judgeQuiet(home('12 Big Rd'), roads))
    expect(r.road).toMatchObject({ roadClass: 'residential', matchedBy: 'address' })
    expect(r.quiet).toBe(false)
    expect(r.why).toMatch(/mi from Big Road \(primary\)/)
  })

  it('does not list the home\'s own road as a nearby major road', () => {
    const r = measured(judgeQuiet(home('7 Big Rd'), [road(1, 'primary', 'Big Road', 15)]))
    expect(r.why).toBe('not quiet: on Big Road (primary)')
  })

  it('says so when it cannot tell which road the home is on', () => {
    const r = judgeQuiet(home('12 Oak St'), [road(1, 'residential', 'Oak Street', 300)])
    expect(r.status).toBe('unknown_road')
  })
})

describe('measureQuietStreet (from the places file)', () => {
  it('scores each home from the roads stored around it', () => {
    const { db, close } = openPlaces({
      roads: [roadRow(1, 'residential', 'Oak Street', 20), roadRow(2, 'primary', 'Big Road', 15 + 2000), roadRow(3, 'residential', 'Far Lane', 5000)]
    })
    try {
      const result = measureQuietStreet(db, [
        { id: 'a', ...at(0), address: '1 Oak St' },
        { id: 'b', ...at(2000), address: '2 Big Rd' },
        { id: 'c', lat: Number.NaN, lon: 0 }
      ], OSM_SOURCE)
      expect(result.status).toBe('partial')
      expect(result.matching).toBe(1)
      expect(result.homes.a).toMatchObject({ status: 'measured', quiet: true, road: { name: 'Oak Street' } })
      expect(result.homes.b).toMatchObject({ status: 'measured', quiet: false })
      expect(result.homes.c).toMatchObject({ status: 'unavailable' })
      expect(result.source).toEqual(OSM_SOURCE)
    } finally {
      close()
    }
  })

  it('does not see roads farther away than it looks (a quarter mile and a bit)', () => {
    const { db, close } = openPlaces({ roads: [roadRow(1, 'residential', 'Oak Street', 20), roadRow(2, 'motorway', 'Interstate 1', 600)] })
    try {
      const r = measureQuietStreet(db, [{ id: 'a', ...at(0), address: '1 Oak St' }], OSM_SOURCE).homes.a as QuietMeasured
      expect(r.quiet).toBe(true)
      expect(r.nearestMajorRoad).toBeNull()
    } finally {
      close()
    }
  })

  it('leaves a home outside the data\'s coverage unverified instead of calling it quiet', () => {
    const { db, close } = openPlaces({ roads: [roadRow(1, 'residential', 'Oak Street', 20)] })
    try {
      const result = measureQuietStreet(db, [{ id: 'far', lat: 40, lon: -100, address: '1 Oak St' }], OSM_SOURCE)
      expect(result).toMatchObject({ status: 'unverified', reason: ENRICHMENT_UNAVAILABLE, detail: 'map data covers the test area only', matching: 0 })
      expect(result.homes.far).toEqual({ status: 'unavailable', reason: 'map data covers the test area only' })
    } finally {
      close()
    }
  })
})
