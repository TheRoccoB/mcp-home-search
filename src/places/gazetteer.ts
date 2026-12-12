// The bundled town list: US Census Gazetteer places and county subdivisions, trimmed to name, state,
// counties, type, coordinates and land area. Built by scripts/build-gazetteer.ts; source and licence
// in assets/gazetteer/README.md. Loaded once, from disk, with no network access.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { normalizeName } from './normalize.js'

/** `place`: incorporated place or CDP. `cousub`: county subdivision (township, New England town). */
export type PlaceKind = 'place' | 'cousub'

export interface Place {
  /** Stable within one data build, e.g. "NJ|Hamilton|Mercer County|township". */
  id: string
  /** Name without the Census type word: "Hamilton", not "Hamilton township". */
  name: string
  /** Two-letter postal code. */
  state: string
  /** County or counties the town lies in, e.g. ["Mercer County"]. Usually one. */
  counties: string[]
  /** Census type word: city, town, village, borough, township, CDP and so on. May be empty. */
  type: string
  /** Internal point (roughly the centre) of the town. */
  lat: number
  lon: number
  landSqMi: number
  kind: PlaceKind
  /** Other names the town is known by ("Ventura" for "San Buenaventura (Ventura)"). */
  aliases: string[]
}

export const GAZETTEER_COLUMNS = [
  'name',
  'state',
  'counties',
  'type',
  'lat',
  'lon',
  'land_sqmi',
  'kind',
  'aliases'
] as const

export const DEFAULT_GAZETTEER_PATH = fileURLToPath(
  new URL('../../assets/gazetteer/places.tsv.gz', import.meta.url)
)

/** "Hamilton township, Mercer County, NJ". */
export function placeLabel(place: Place): string {
  // "Indianapolis city (balance)" reads as "Indianapolis city".
  const type = place.type.replace(/\s*\(balance\)$/, '')
  const name = type ? `${place.name} ${type}` : place.name
  const county = place.counties.length > 0 ? `, ${place.counties.join(' / ')}` : ''
  return `${name}${county}, ${place.state}`
}

/** Parse the TSV text. Throws on a malformed header or row, so a bad data file fails loudly. */
export function parseGazetteerTsv(text: string): Omit<Place, 'id'>[] {
  const lines = text.split('\n').filter(l => l.length > 0)
  const header = lines.shift()
  if (header !== GAZETTEER_COLUMNS.join('\t')) {
    throw new Error(`gazetteer: unexpected header ${JSON.stringify(header)}`)
  }
  return lines.map((line, i) => {
    const c = line.split('\t')
    if (c.length !== GAZETTEER_COLUMNS.length) throw new Error(`gazetteer: bad row ${i + 2}`)
    const [name, state, counties, type, lat, lon, area, kind, aliases] = c as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string
    ]
    const place = {
      name,
      state,
      type,
      counties: counties ? counties.split(';') : [],
      lat: Number(lat),
      lon: Number(lon),
      landSqMi: Number(area),
      kind: kind as PlaceKind,
      aliases: aliases ? aliases.split(';') : []
    }
    if (!name || !/^[A-Z]{2}$/.test(state) || !Number.isFinite(place.lat) || !Number.isFinite(place.lon)
      || !Number.isFinite(place.landSqMi) || (kind !== 'place' && kind !== 'cousub')) {
      throw new Error(`gazetteer: bad row ${i + 2}`)
    }
    return place
  })
}

export class Gazetteer {
  readonly places: readonly Place[]
  private readonly byName = new Map<string, Place[]>()
  private readonly byCompactName = new Map<string, Place[]>()
  private readonly byState = new Map<string, Place[]>()

  constructor(rows: readonly Omit<Place, 'id'>[]) {
    const seen = new Map<string, number>()
    this.places = rows.map((row) => {
      const base = `${row.state}|${row.name}|${row.counties[0] ?? ''}|${row.type}`
      const n = (seen.get(base) ?? 0) + 1
      seen.set(base, n)
      return { ...row, id: n === 1 ? base : `${base}|${n}` }
    })
    for (const place of this.places) {
      const keys = new Set([place.name, ...place.aliases].map(normalizeName))
      for (const key of keys) {
        const list = this.byName.get(key) ?? []
        list.push(place)
        this.byName.set(key, list)
        const compact = key.replace(/ /g, '')
        const compactList = this.byCompactName.get(compact) ?? []
        if (!compactList.includes(place)) compactList.push(place)
        this.byCompactName.set(compact, compactList)
      }
      const inState = this.byState.get(place.state) ?? []
      inState.push(place)
      this.byState.set(place.state, inState)
    }
  }

  /** Towns whose name or alias normalizes to `name`, in one state or (state omitted) anywhere. */
  lookup(name: string, state?: string): Place[] {
    const all = this.byName.get(normalizeName(name)) ?? []
    return state ? all.filter(p => p.state === state) : [...all]
  }

  /** Like lookup, ignoring spaces: "Mc Allen" finds McAllen and "De Kalb" finds DeKalb. */
  lookupCompact(name: string, state?: string): Place[] {
    const all = this.byCompactName.get(normalizeName(name).replace(/ /g, '')) ?? []
    return state ? all.filter(p => p.state === state) : [...all]
  }

  inState(state: string): readonly Place[] {
    return this.byState.get(state) ?? []
  }

  byId(id: string): Place | undefined {
    return this.places.find(p => p.id === id)
  }
}

export function loadGazetteer(path: string = DEFAULT_GAZETTEER_PATH): Gazetteer {
  const raw = readFileSync(path)
  const text = path.endsWith('.gz') ? gunzipSync(raw).toString('utf8') : raw.toString('utf8')
  return new Gazetteer(parseGazetteerTsv(text))
}

let cached: Gazetteer | undefined

/** The bundled gazetteer, loaded on first use (about 50,000 towns, well under a second). */
export function getGazetteer(): Gazetteer {
  cached ??= loadGazetteer()
  return cached
}
