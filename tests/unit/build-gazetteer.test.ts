import { describe, expect, it } from 'vitest'
import { sameTown, type SameTownRow } from '../../scripts/build-gazetteer.js'

// The merge rule of the data build (scripts/build-gazetteer.ts), on made-up rows.

function row(over: Partial<SameTownRow>): SameTownRow {
  return {
    state: 'NJ',
    counties: ['Mercer County'],
    type: 'township',
    lat: 40.35,
    lon: -74.8,
    landSqMi: 58,
    kind: 'cousub',
    funcstat: 'A',
    ...over
  }
}

describe('sameTown', () => {
  it('keeps a borough apart from the larger same-name township around it', () => {
    const township = row({})
    const borough = row({ type: 'borough', kind: 'place', lat: 40.389, lon: -74.764, landSqMi: 0.72 })
    expect(sameTown(borough, township)).toBe(false)
    expect(sameTown(township, borough)).toBe(false)
  })

  it('keeps same-name townships in neighbouring counties apart', () => {
    expect(sameTown(row({}), row({ counties: ['Hunterdon County'], lat: 40.38, landSqMi: 57 }))).toBe(false)
  })

  it('merges one town listed as a place and as a county subdivision', () => {
    const place = row({ type: 'city', kind: 'place', landSqMi: 1.25 })
    expect(sameTown(place, row({ type: 'city', landSqMi: 1.25 }))).toBe(true)
  })

  it('merges a CDP or a non-functioning place into the town it lies in, in the same county only', () => {
    const town = row({ type: 'town', state: 'MA', counties: ['Hampshire County'] })
    const cdp = row({ type: 'CDP', kind: 'place', state: 'MA', counties: ['Hampshire County'], lat: 40.37, landSqMi: 3, funcstat: 'S' })
    expect(sameTown(town, cdp)).toBe(true)
    expect(sameTown(town, { ...cdp, counties: ['Franklin County'] })).toBe(false)
    const defunct = row({ type: 'city', kind: 'place', lat: 40.4, landSqMi: 20, funcstat: 'N' })
    expect(sameTown(row({ kind: 'place', type: 'metro government (balance)', landSqMi: 260, funcstat: 'F' }), defunct)).toBe(true)
  })
})
