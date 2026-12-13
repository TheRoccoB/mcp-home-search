// Synthetic roads and places for unit tests (made-up, around 30N 97W), and a helper that writes
// them into a real places file in a temporary directory.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PlacesDb, PlacesWriter, type PlaceRow, type Road, type RoadRow } from '../../../src/enrich/index.js'

export const M = 1 / 111_320 // one meter of latitude, in degrees
const mLon = M / Math.cos((30 * Math.PI) / 180) // one meter of longitude at 30N

/** An east-west road `metersNorth` of the point (30, -97), 2 km long. */
export function road(id: number, highway: string, name: string | undefined, metersNorth: number): Road {
  const lat = 30 + metersNorth * M
  return { id, name: name ?? null, roadClass: highway, line: [{ lat, lon: -97 - 1000 * mLon }, { lat, lon: -97 + 1000 * mLon }] }
}

/** The same road as a row for a places file. */
export function roadRow(id: number, highway: string, name: string | undefined, metersNorth: number): RoadRow {
  const r = road(id, highway, name, metersNorth)
  return { osmId: id, roadClass: r.roadClass, name: r.name, line: r.line }
}

/** A point `metersNorth` and `metersEast` of (30, -97). */
export function at(metersNorth: number, metersEast = 0): { lat: number, lon: number } {
  return { lat: 30 + metersNorth * M, lon: -97 + metersEast * mLon }
}

export interface SyntheticPlaces {
  places?: PlaceRow[]
  roads?: RoadRow[]
  /** Extra covered points (cells with roads are covered anyway). Default: (30, -97). */
  coverage?: Array<{ lat: number, lon: number }>
  meta?: Record<string, string>
}

/** Writes a places file in a new temporary directory; `cleanup` deletes it. */
export function writePlacesFile(data: SyntheticPlaces): { file: string, cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'places-test-'))
  const file = join(dir, 'places.sqlite')
  const writer = new PlacesWriter(file)
  for (const p of data.places ?? []) writer.addPlace(p)
  for (const r of data.roads ?? []) writer.addRoad(r)
  for (const p of data.coverage ?? [at(0)]) writer.addCoverage(p)
  writer.finish({ region: 'test', coverage: 'the test area', osm_data_date: '2026-12-01', built_at: '2026-12-02T00:00:00Z', ...data.meta })
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** Opens a synthetic places file; `close` closes and deletes it. */
export function openPlaces(data: SyntheticPlaces): { db: PlacesDb, file: string, close: () => void } {
  const { file, cleanup } = writePlacesFile(data)
  const db = PlacesDb.open(file)
  return { db, file, close: () => (db.close(), cleanup()) }
}
