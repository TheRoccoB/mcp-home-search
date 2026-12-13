// The places file: every place kind the search measures, and the roads the quiet-street check
// reads, for a whole region (the US), in one SQLite file next to homes.sqlite. It is built on a
// laptop by `pnpm places:build` (scripts/build-places.ts) from OpenStreetMap and NCES data, copied
// to the server by scripts/upload-places.sh, and opened read-only once per process. Nothing here
// touches the network.
//
// Layout (schema version 1):
//   meta(key, value)                      data date, sources, licences, build facts
//   kinds(code, kind)                     the integer code of each place kind in places_index
//   places(id, kind, name, lat, lon, source, ref, area, geom)
//   places_index  R-tree (id, lon, lat, kind code): bounding box of each place, one row per kind
//   roads(id, osm_id, class, name, geom)
//   roads_index   R-tree (id, lon, lat): bounding box of each road
//   coverage(cell)                        0.1-degree cells that hold any road: where the data reaches
//
// Geometry blobs are little-endian Int32: [parts, (points, lat*1e7, lon*1e7, ...) per part], the
// precision OpenStreetMap itself stores. R-tree boxes are 32-bit floats, rounded outward by
// SQLite, so they only ever pre-filter; distances are always computed from the geometry.
import { existsSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { bboxOf, padBBox, type BBox, type LatLon } from './geo.js'
import { PLACE_KINDS, type PlaceKind } from './kinds.js'

export const PLACES_SCHEMA_VERSION = '1'
export const PLACES_FILE_NAME = 'places.sqlite'
/** Size of a coverage cell, in degrees. */
export const COVERAGE_CELL_DEGREES = 0.1

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS kinds (code INTEGER PRIMARY KEY, kind TEXT NOT NULL UNIQUE) STRICT;
CREATE TABLE IF NOT EXISTS places (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  source TEXT NOT NULL,
  ref TEXT,
  area INTEGER NOT NULL DEFAULT 0,
  geom BLOB
) STRICT;
CREATE VIRTUAL TABLE IF NOT EXISTS places_index USING rtree(id, min_lon, max_lon, min_lat, max_lat, min_kind, max_kind);
CREATE TABLE IF NOT EXISTS roads (
  id INTEGER PRIMARY KEY,
  osm_id INTEGER NOT NULL,
  class TEXT NOT NULL,
  name TEXT,
  geom BLOB NOT NULL
) STRICT;
CREATE VIRTUAL TABLE IF NOT EXISTS roads_index USING rtree(id, min_lon, max_lon, min_lat, max_lat);
CREATE TABLE IF NOT EXISTS coverage (cell INTEGER PRIMARY KEY) STRICT, WITHOUT ROWID;
`

/** Facts about a places file, from its meta table. */
export interface PlacesMeta {
  schemaVersion: string
  /** Date of the OpenStreetMap data (YYYY-MM-DD), from the extract's replication timestamp. */
  osmDataDate: string | null
  /** Region the file covers, such as "us" or "us/california". */
  region: string | null
  /**
   * Plain name of the area the OpenStreetMap data covers, such as "California" or "the US", from
   * the `coverage` meta row (the build writes it from the regions it read).
   */
  coverage: string | null
  /** True when the nationwide NCES school lists are in the file: schools are covered everywhere. */
  schoolsNationwide: boolean
  builtAt: string | null
  /** Every meta key, as stored. */
  all: Record<string, string>
}

// ---------------------------------------------------------------------------------------------
// Geometry blobs

export function encodeGeometry(parts: readonly (readonly LatLon[])[]): Uint8Array {
  const total = 1 + parts.reduce((n, p) => n + 1 + p.length * 2, 0)
  const out = new Int32Array(total)
  let i = 0
  out[i++] = parts.length
  for (const part of parts) {
    out[i++] = part.length
    for (const p of part) {
      out[i++] = Math.round(p.lat * 1e7)
      out[i++] = Math.round(p.lon * 1e7)
    }
  }
  return new Uint8Array(out.buffer)
}

export function decodeGeometry(blob: Uint8Array): LatLon[][] {
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  const read = (k: number) => view.getInt32(k * 4, true)
  const parts: LatLon[][] = []
  let i = 0
  const count = read(i++)
  for (let p = 0; p < count; p++) {
    const n = read(i++)
    const part: LatLon[] = new Array(n)
    for (let k = 0; k < n; k++) {
      part[k] = { lat: read(i) / 1e7, lon: read(i + 1) / 1e7 }
      i += 2
    }
    parts.push(part)
  }
  return parts
}

/**
 * Douglas-Peucker simplification: drops points that lie within `toleranceMeters` of the line kept,
 * so a distance measured to the result is off by at most that much. Keeps the first and last point.
 */
export function simplifyLine(line: readonly LatLon[], toleranceMeters: number): LatLon[] {
  if (line.length <= 2 || toleranceMeters <= 0) return [...line]
  const ref = line[0]!
  const mPerDegLat = 111_320
  const mPerDegLon = 111_320 * Math.cos((ref.lat * Math.PI) / 180)
  const xs = line.map(p => (p.lon - ref.lon) * mPerDegLon)
  const ys = line.map(p => (p.lat - ref.lat) * mPerDegLat)
  const keep = new Uint8Array(line.length)
  keep[0] = 1
  keep[line.length - 1] = 1
  const stack: Array<[number, number]> = [[0, line.length - 1]]
  while (stack.length > 0) {
    const [a, b] = stack.pop()!
    const dx = xs[b]! - xs[a]!
    const dy = ys[b]! - ys[a]!
    const len2 = dx * dx + dy * dy
    let worst = -1
    let worstD = toleranceMeters
    for (let i = a + 1; i < b; i++) {
      const px = xs[i]! - xs[a]!
      const py = ys[i]! - ys[a]!
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, (px * dx + py * dy) / len2))
      const d = Math.hypot(px - t * dx, py - t * dy)
      if (d > worstD) {
        worstD = d
        worst = i
      }
    }
    if (worst >= 0) {
      keep[worst] = 1
      stack.push([a, worst], [worst, b])
    }
  }
  return line.filter((_, i) => keep[i] === 1)
}

/** Coverage cell number of a point (row-major on a 0.1-degree grid). */
export function coverageCell(p: LatLon): number {
  const row = Math.floor((p.lat + 90) / COVERAGE_CELL_DEGREES)
  const col = Math.floor((p.lon + 180) / COVERAGE_CELL_DEGREES)
  return row * 4000 + col
}

// ---------------------------------------------------------------------------------------------
// Writing (the build script and the tests)

export interface PlaceRow {
  kind: PlaceKind
  name: string | null
  source: string
  /** Where it came from, such as "osm:w123" or "nces:060000100001". */
  ref?: string
  /** A point, or the outline of a way or relation. */
  point?: LatLon
  parts?: readonly (readonly LatLon[])[]
  /** True when `parts` are closed rings, so a home inside is 0 mi away. */
  area?: boolean
}

export interface RoadRow {
  osmId: number
  roadClass: string
  name: string | null
  line: readonly LatLon[]
}

/** Writes a new places file. Call finish() to write the metadata and close it. */
export class PlacesWriter {
  readonly db: DatabaseSync
  private readonly insertPlace
  private readonly insertPlaceIndex
  private readonly insertRoad
  private readonly insertRoadIndex
  private readonly insertCell
  private readonly cells = new Set<number>()
  private inTransaction = false
  private pending = 0
  readonly counts: Record<string, number> = {}
  roads = 0

  constructor(file: string) {
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA page_size = 4096;')
    this.db.exec(SCHEMA)
    const kinds = this.db.prepare('INSERT OR REPLACE INTO kinds (code, kind) VALUES (?, ?)')
    PLACE_KINDS.forEach((kind, code) => kinds.run(code, kind))
    this.insertPlace = this.db.prepare(
      'INSERT INTO places (kind, name, lat, lon, source, ref, area, geom) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    )
    this.insertPlaceIndex = this.db.prepare('INSERT INTO places_index VALUES (?, ?, ?, ?, ?, ?, ?)')
    this.insertRoad = this.db.prepare('INSERT INTO roads (osm_id, class, name, geom) VALUES (?, ?, ?, ?)')
    this.insertRoadIndex = this.db.prepare('INSERT INTO roads_index VALUES (?, ?, ?, ?, ?)')
    this.insertCell = this.db.prepare('INSERT OR IGNORE INTO coverage (cell) VALUES (?)')
  }

  private tick(): void {
    if (!this.inTransaction) {
      this.db.exec('BEGIN')
      this.inTransaction = true
    }
    if (++this.pending >= 50_000) this.commit()
  }

  private commit(): void {
    if (this.inTransaction) this.db.exec('COMMIT')
    this.inTransaction = false
    this.pending = 0
  }

  addPlace(row: PlaceRow): void {
    const points = row.parts ? row.parts.flat() : row.point ? [row.point] : []
    const box = bboxOf(points)
    if (!box) return
    this.tick()
    const center = row.parts ? { lat: (box.south + box.north) / 2, lon: (box.west + box.east) / 2 } : row.point!
    const geom = row.parts ? encodeGeometry(row.parts) : null
    const { lastInsertRowid } = this.insertPlace.run(
      row.kind,
      row.name,
      center.lat,
      center.lon,
      row.source,
      row.ref ?? null,
      row.area ? 1 : 0,
      geom
    )
    const code = PLACE_KINDS.indexOf(row.kind)
    this.insertPlaceIndex.run(lastInsertRowid, box.west, box.east, box.south, box.north, code, code)
    this.counts[row.kind] = (this.counts[row.kind] ?? 0) + 1
  }

  addRoad(row: RoadRow): void {
    const box = bboxOf(row.line)
    if (!box) return
    this.tick()
    const { lastInsertRowid } = this.insertRoad.run(row.osmId, row.roadClass, row.name, encodeGeometry([row.line]))
    this.insertRoadIndex.run(lastInsertRowid, box.west, box.east, box.south, box.north)
    for (const p of row.line) {
      const cell = coverageCell(p)
      if (!this.cells.has(cell)) {
        this.cells.add(cell)
        this.insertCell.run(cell)
      }
    }
    this.roads++
  }

  /** Marks a cell as covered without a road (tests, and regions with places but no roads). */
  addCoverage(p: LatLon): void {
    this.insertCell.run(coverageCell(p))
  }

  finish(meta: Record<string, string>): void {
    this.commit()
    const put = this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
    put.run('schema_version', PLACES_SCHEMA_VERSION)
    for (const [key, value] of Object.entries(meta)) put.run(key, value)
    for (const kind of PLACE_KINDS) put.run(`count_${kind}`, String(this.counts[kind] ?? 0))
    put.run('count_roads', String(this.roads))
    this.db.exec('ANALYZE')
    this.db.close()
  }
}

// ---------------------------------------------------------------------------------------------
// Reading (the server)

export interface StoredPlace {
  name: string | null
  lat: number
  lon: number
  source: string
  area: boolean
  /** Outline for ways and relations; undefined for points. */
  parts?: LatLon[][]
  box: BBox
}

export interface StoredRoad {
  id: number
  name: string | null
  roadClass: string
  line: LatLon[]
}

export class PlacesFileError extends Error {}

/** A places file opened read-only. Every lookup is synchronous and touches only the disk. */
export class PlacesDb {
  readonly meta: PlacesMeta
  readonly file: string
  private readonly db: DatabaseSync
  private readonly kindCodes = new Map<PlaceKind, number>()
  private readonly placesIn
  private readonly roadsIn
  private readonly hasCell

  private constructor(file: string) {
    this.file = file
    this.db = new DatabaseSync(file, { readOnly: true })
    try {
      const all: Record<string, string> = {}
      for (const row of this.db.prepare('SELECT key, value FROM meta').all() as Array<{ key: string, value: string }>) {
        all[row.key] = row.value
      }
      if (all.schema_version !== PLACES_SCHEMA_VERSION) {
        throw new PlacesFileError(`places file ${file} has schema version ${all.schema_version ?? '(none)'}, expected ${PLACES_SCHEMA_VERSION}`)
      }
      this.meta = {
        schemaVersion: all.schema_version,
        osmDataDate: all.osm_data_date ?? null,
        region: all.region ?? null,
        coverage: all.coverage ?? null,
        schoolsNationwide: all.nces_public_year !== undefined,
        builtAt: all.built_at ?? null,
        all
      }
      for (const row of this.db.prepare('SELECT code, kind FROM kinds').all() as Array<{ code: number, kind: PlaceKind }>) {
        this.kindCodes.set(row.kind, row.code)
      }
      this.placesIn = this.db.prepare(`
        SELECT p.name, p.lat, p.lon, p.source, p.area, p.geom, i.min_lon, i.max_lon, i.min_lat, i.max_lat
        FROM places_index i JOIN places p ON p.id = i.id
        WHERE i.max_lon >= ? AND i.min_lon <= ? AND i.max_lat >= ? AND i.min_lat <= ?
          AND i.min_kind <= ? AND i.max_kind >= ?`)
      this.roadsIn = this.db.prepare(`
        SELECT r.id, r.name, r.class, r.geom
        FROM roads_index i JOIN roads r ON r.id = i.id
        WHERE i.max_lon >= ? AND i.min_lon <= ? AND i.max_lat >= ? AND i.min_lat <= ?`)
      this.hasCell = this.db.prepare('SELECT 1 AS ok FROM coverage WHERE cell = ?')
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  /** Opens the file read-only; throws PlacesFileError when it is not a usable places file. */
  static open(file: string): PlacesDb {
    try {
      return new PlacesDb(file)
    } catch (error) {
      if (error instanceof PlacesFileError) throw error
      throw new PlacesFileError(`cannot read places file ${file}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Opens the file when it exists. Returns null when there is no file; logs and returns null
   * when it exists but cannot be used, so the server still starts (map criteria then say why).
   */
  static openIfPresent(file: string, log: (message: string) => void = console.error): PlacesDb | null {
    if (!existsSync(file) || !statSync(file).isFile()) return null
    try {
      return PlacesDb.open(file)
    } catch (error) {
      log(`[places] ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  /**
   * Whether the OpenStreetMap data reaches this point: the build marks every 0.1-degree cell that
   * holds a road of the regions it read (the `coverage` table), so this is decided by the data, and
   * adding regions is a rebuild, not a code change.
   */
  covers(p: LatLon): boolean {
    return this.hasCell.get(coverageCell(p)) !== undefined
  }

  /** Whether places of this kind are known around this point (schools: NCES, nationwide). */
  coversKind(p: LatLon, kind: PlaceKind): boolean {
    return (kind === 'school' && this.meta.schoolsNationwide) || this.covers(p)
  }

  /** Reason for a home the data does not reach, such as "map data covers California only". */
  outsideReason(): string {
    return this.meta.coverage ? `map data covers ${this.meta.coverage} only` : 'outside the area this server\'s map data covers'
  }

  /** Places of one kind whose bounding box comes within `miles` of the point. */
  placesNear(p: LatLon, kind: PlaceKind, miles: number): StoredPlace[] {
    const code = this.kindCodes.get(kind)
    if (code === undefined) return []
    const box = padBBox({ south: p.lat, west: p.lon, north: p.lat, east: p.lon }, miles, 1e-5)
    const rows = this.placesIn.all(box.west, box.east, box.south, box.north, code, code) as Array<{
      name: string | null
      lat: number
      lon: number
      source: string
      area: number
      geom: Uint8Array | null
      min_lon: number
      max_lon: number
      min_lat: number
      max_lat: number
    }>
    return rows.map((r) => {
      const place: StoredPlace = {
        name: r.name,
        lat: r.lat,
        lon: r.lon,
        source: r.source,
        area: r.area === 1,
        box: { south: r.min_lat, west: r.min_lon, north: r.max_lat, east: r.max_lon }
      }
      if (r.geom) place.parts = decodeGeometry(r.geom)
      return place
    })
  }

  /** Roads whose bounding box comes within `miles` of the point. */
  roadsNear(p: LatLon, miles: number): StoredRoad[] {
    const box = padBBox({ south: p.lat, west: p.lon, north: p.lat, east: p.lon }, miles, 1e-5)
    const rows = this.roadsIn.all(box.west, box.east, box.south, box.north) as Array<{
      id: number
      name: string | null
      class: string
      geom: Uint8Array
    }>
    return rows.map(r => ({ id: r.id, name: r.name, roadClass: r.class, line: decodeGeometry(r.geom)[0] ?? [] }))
  }

  close(): void {
    this.db.close()
  }
}
