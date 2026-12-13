import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  PLACE_KINDS,
  PlacesDb,
  PlacesFileError,
  decodeGeometry,
  encodeGeometry,
  kindsForTags,
  osmiumPlaceFilters,
  simplifyLine
} from '../../../src/enrich/index.js'
import { at, openPlaces, roadRow, writePlacesFile } from './synthetic.js'

describe('kinds from OpenStreetMap tags', () => {
  it('maps tags onto every kind the search measures', () => {
    expect(kindsForTags({ leisure: 'park' })).toEqual(['park'])
    expect(kindsForTags({ leisure: 'playground' })).toEqual(['playground'])
    expect(kindsForTags({ shop: 'supermarket' })).toEqual(['grocery'])
    expect(kindsForTags({ shop: 'greengrocer' })).toEqual(['grocery'])
    expect(kindsForTags({ highway: 'bus_stop' })).toEqual(['transit_stop'])
    expect(kindsForTags({ railway: 'tram_stop' })).toEqual(['transit_stop'])
    expect(kindsForTags({ public_transport: 'platform', railway: 'station' })).toEqual(['transit_stop'])
    expect(kindsForTags({ amenity: 'school' })).toEqual(['school'])
    expect(kindsForTags({ amenity: 'hospital' })).toEqual(['hospital'])
    expect(kindsForTags({ amenity: 'pharmacy' })).toEqual(['pharmacy'])
    expect(kindsForTags({ amenity: 'library' })).toEqual(['library'])
    expect(kindsForTags({ leisure: 'fitness_centre' })).toEqual(['gym'])
  })

  it('ignores what is not one of them, and can give two kinds for one object', () => {
    expect(kindsForTags({ shop: 'clothes' })).toEqual([])
    expect(kindsForTags({ amenity: 'driving_school' })).toEqual([])
    expect(kindsForTags({ highway: 'residential' })).toEqual([])
    expect(kindsForTags({ amenity: 'pharmacy', shop: 'supermarket' })).toEqual(['grocery', 'pharmacy'])
  })

  it('builds osmium filters that cover every rule', () => {
    const filters = osmiumPlaceFilters()
    expect(filters).toContain('nwr/leisure=park,playground,fitness_centre')
    expect(filters).toContain('nwr/amenity=school,hospital,pharmacy,library')
    expect(filters).toContain('nwr/shop=supermarket,grocery,greengrocer,wholesale')
    expect(filters).toContain('nwr/highway=bus_stop')
    expect(filters.every(f => /^nwr\/[a-z_]+=[a-z_,]+$/.test(f))).toBe(true)
  })
})

describe('geometry', () => {
  it('round-trips parts at OpenStreetMap precision (1e-7 degrees)', () => {
    const parts = [[{ lat: 30.1234567, lon: -97.7654321 }, { lat: 30.2, lon: -97.8 }], [{ lat: -45.0000001, lon: 170.5 }]]
    expect(decodeGeometry(encodeGeometry(parts))).toEqual(parts)
  })

  it('simplifies a line within the tolerance, keeping the ends and real bends', () => {
    const straight = Array.from({ length: 50 }, (_, i) => at(0.5 * Math.sin(i), i * 20))
    const simple = simplifyLine(straight, 5)
    expect(simple).toEqual([straight[0], straight[49]])
    const bend = [at(0, 0), at(0, 100), at(100, 100)]
    expect(simplifyLine(bend, 5)).toEqual(bend)
  })
})

describe('the places file', () => {
  it('opens read-only and reads its metadata', () => {
    const { db, close } = openPlaces({
      places: [{ kind: 'park', name: 'P', source: 'osm', point: at(10) }],
      roads: [roadRow(1, 'residential', 'Oak Street', 20)],
      meta: { region: 'us/test', osm_data_date: '2026-12-01' }
    })
    try {
      expect(db.meta).toMatchObject({ schemaVersion: '1', region: 'us/test', osmDataDate: '2026-12-01' })
      expect(db.meta.all.count_park).toBe('1')
      expect(db.meta.all.count_roads).toBe('1')
      expect(PLACE_KINDS.every(k => db.meta.all[`count_${k}`] !== undefined)).toBe(true)
      expect(db.covers(at(0))).toBe(true)
      expect(db.covers({ lat: 45, lon: -120 })).toBe(false)
    } finally {
      close()
    }
  })

  it('is absent: openIfPresent returns null and logs nothing', () => {
    const logs: string[] = []
    expect(PlacesDb.openIfPresent('/dev/null/places.sqlite', m => logs.push(m))).toBeNull()
    expect(logs).toEqual([])
  })

  it('is not a places file: openIfPresent logs why and returns null, open throws', () => {
    const dir = mkdtempSync(join(tmpdir(), 'places-bad-'))
    try {
      const junk = join(dir, 'places.sqlite')
      writeFileSync(junk, 'not a database')
      const logs: string[] = []
      expect(PlacesDb.openIfPresent(junk, m => logs.push(m))).toBeNull()
      expect(logs[0]).toMatch(/\[places\] cannot read places file/)
      expect(() => PlacesDb.open(junk)).toThrow(PlacesFileError)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses a file of another schema version', () => {
    const { file, cleanup } = writePlacesFile({ meta: { schema_version: '99' } })
    try {
      expect(() => PlacesDb.open(file)).toThrow(/schema version 99/)
    } finally {
      cleanup()
    }
  })
})
