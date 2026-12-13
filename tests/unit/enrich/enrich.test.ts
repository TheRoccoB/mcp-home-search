import { describe, expect, it } from 'vitest'
import { OSM_SOURCE, enrichHomes } from '../../../src/enrich/index.js'
import { at, openPlaces, roadRow } from './synthetic.js'

const HOMES = [{ id: 'a', ...at(0), address: '1 Oak St' }]

describe('enrichHomes (from the places file)', () => {
  it('measures each kind once, at the largest distance asked', () => {
    const { db, close } = openPlaces({ places: [{ kind: 'park', name: 'P', source: 'osm', point: at(1000) }] })
    try {
      const report = enrichHomes(db, HOMES, {
        near: [{ kind: 'park', maxMiles: 0.5 }, { kind: 'park', maxMiles: 2 }, { kind: 'school', maxMiles: 1 }]
      })
      expect(report.near.map(r => [r.kind, r.maxMiles])).toEqual([['park', 2], ['school', 1]])
      expect(report.near[0]!.homes.a).toMatchObject({ status: 'measured', name: 'P', meets: true })
      expect(report.near[1]!.homes.a).toMatchObject({ status: 'none_within' })
      expect(report.quietStreet).toBeUndefined()
    } finally {
      close()
    }
  })

  it('credits OpenStreetMap and says how old the data is', () => {
    const { db, close } = openPlaces({ roads: [roadRow(1, 'residential', 'Oak Street', 20)], meta: { osm_data_date: '2026-11-30', nces_public_year: '2024-25' } })
    try {
      const report = enrichHomes(db, HOMES, { near: [{ kind: 'park', maxMiles: 1 }], quietStreet: true })
      expect(OSM_SOURCE).toMatchObject({ attribution: '© OpenStreetMap contributors', license: 'ODbL', url: 'https://www.openstreetmap.org/copyright' })
      expect(report.source).toMatchObject({ ...OSM_SOURCE, data_date: '2026-11-30' })
      expect(report.source!.description).toBe('OpenStreetMap data from 2026-11-30, the test area only; schools nationwide from NCES (US Department of Education, public domain). Straight-line distances.')
      expect(report.near[0]!.source).toEqual(report.source)
      expect(report.quietStreet).toMatchObject({ status: 'measured', matching: 1, source: report.source })
    } finally {
      close()
    }
  })

  it('checks only the first maxHomes homes when asked; the rest are reported as not checked', () => {
    const { db, close } = openPlaces({ roads: [roadRow(1, 'residential', 'Oak Street', 20)] })
    try {
      const homes = [
        { id: 'top', ...at(0), address: '1 Oak St' },
        { id: 'second', ...at(0, 10), address: '2 Oak St' },
        { id: 'third', ...at(0, 20), address: '3 Oak St' }
      ]
      const report = enrichHomes(db, homes, { quietStreet: true }, { maxHomes: 2 })
      expect(report.quietStreet).toMatchObject({ status: 'partial', matching: 2 })
      expect(report.quietStreet!.homes.third).toEqual({ status: 'unavailable', reason: 'not checked: only the first 2 homes are checked' })
    } finally {
      close()
    }
  })

  it('answers dozens of homes in a few milliseconds each', () => {
    const places = Array.from({ length: 5000 }, (_, i) => ({ kind: 'transit_stop' as const, name: null, source: 'osm', point: at((i % 100) * 50 - 2500, Math.floor(i / 100) * 50 - 2500) }))
    const roads = Array.from({ length: 200 }, (_, i) => roadRow(i, i % 10 === 0 ? 'primary' : 'residential', `Road ${i}`, i * 25 - 2500))
    const { db, close } = openPlaces({ places, roads })
    try {
      const homes = Array.from({ length: 50 }, (_, i) => ({ id: `h${i}`, ...at(i * 37 - 900, i * 41 - 1000), address: `${i} Road ${i}` }))
      const started = performance.now()
      const report = enrichHomes(db, homes, { near: [{ kind: 'transit_stop', maxMiles: 0.5 }, { kind: 'park', maxMiles: 1 }], quietStreet: true })
      const perHome = (performance.now() - started) / homes.length
      expect(report.near[0]!.status).toBe('measured')
      expect(perHome).toBeLessThan(20) // generous for slow CI machines; about 1 ms locally
    } finally {
      close()
    }
  })
})
