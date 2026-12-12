// Builds assets/gazetteer/places.tsv.gz from US Census Gazetteer files. Run by hand, never in tests:
//
//   pnpm tsx scripts/build-gazetteer.ts <dir with the unzipped Census files>
//
// The input files and where to download them are listed in assets/gazetteer/README.md. This script
// reads local files only; it makes no network calls.

import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { STATISTICAL_PLACE_TYPES, normalizeName, splitTypeSuffix } from '../src/places/normalize.js'
import { haversineMiles } from '../src/places/geo.js'
import { GAZETTEER_COLUMNS, type PlaceKind } from '../src/places/gazetteer.js'

const VINTAGE = '2026'
// County subdivisions with a working or legal government: A active, B partly active, C active but
// coextensive with a place, G active and subordinate to another unit. Statistical areas (S, such as
// census county divisions), fictitious (F), inactive (I) and non-functioning (N) ones are dropped:
// nobody names them when looking for a home, and they would make real names ambiguous.
const KEEP_COUSUB_FUNCSTAT = new Set(['A', 'B', 'C', 'G'])
// Places: drop inactive (I) entries. Fictitious (F) ones are kept: they are the "balance" parts of
// consolidated cities such as Nashville-Davidson and Indianapolis, the only entries for those cities.
const DROP_PLACE_FUNCSTAT = new Set(['I'])
// Two entries with the same name closer than this (or inside the larger one's radius) are the same
// town; see the merge step below.
const SAME_TOWN_MILES = 5
// Names people use that differ from the Census name.
const EXTRA_ALIASES: Readonly<Record<string, string[]>> = {
  'ID|Boise City': ['Boise'],
  'HI|Urban Honolulu': ['Honolulu']
}

interface Row {
  name: string
  state: string
  counties: string[]
  type: string
  lat: number
  lon: number
  landSqMi: number
  kind: PlaceKind
  aliases: string[]
}

function readPipeTable(path: string): Record<string, string>[] {
  const lines = readFileSync(path, 'utf8').split(/\r?\n/).filter(l => l.trim().length > 0)
  const header = (lines.shift() ?? '').split('|').map(h => h.trim())
  return lines.map((line) => {
    const cells = line.split('|')
    const row: Record<string, string> = {}
    header.forEach((h, i) => {
      row[h] = (cells[i] ?? '').trim()
    })
    return row
  })
}

function field(row: Record<string, string>, key: string): string {
  const value = row[key]
  if (value === undefined) throw new Error(`missing column ${key}`)
  return value
}

function aliasesFor(state: string, base: string, type: string): string[] {
  const aliases = new Set<string>(EXTRA_ALIASES[`${state}|${base}`] ?? [])
  // "San Buenaventura (Ventura)" is also known as "Ventura" and "San Buenaventura".
  const paren = /^(.*?)\s*\(([^)]+)\)\s*$/.exec(base)
  if (paren?.[1] && paren[2]) {
    aliases.add(paren[1])
    aliases.add(paren[2])
  }
  // "Nashville-Davidson", "Louisville/Jefferson County", "Lexington-Fayette": also the first part.
  if (/government|urban county|balance/.test(type) || /\/|-.*County$/.test(base)) {
    const first = base.split(/[-/,]/)[0]?.trim()
    if (first && first !== base && !/County$/.test(first)) aliases.add(first)
  }
  aliases.delete(base)
  return [...aliases]
}

function main(): void {
  const dir = process.argv[2]
  if (!dir) {
    console.error('usage: pnpm tsx scripts/build-gazetteer.ts <dir with unzipped Census files>')
    process.exit(2)
  }
  const countyName = new Map<string, string>()
  const validCounties = new Set<string>()
  for (const r of readPipeTable(join(dir, `${VINTAGE}_Gaz_counties_national.txt`))) {
    countyName.set(field(r, 'GEOID'), field(r, 'NAME'))
    validCounties.add(`${field(r, 'USPS')}|${field(r, 'NAME')}`)
  }

  // Place → counties, from the 2020 place-by-county reference file (places can span counties).
  const placeCounties = new Map<string, string[]>()
  for (const r of readPipeTable(join(dir, 'national_place_by_county2020.txt'))) {
    const key = field(r, 'STATEFP') + field(r, 'PLACEFP')
    const list = placeCounties.get(key) ?? []
    list.push(field(r, 'COUNTYNAME'))
    placeCounties.set(key, list)
  }

  // All county subdivisions (statistical ones too) cover each state completely, so the nearest one
  // gives a county for the few places that are newer than the 2020 reference file.
  const allCousubs: { state: string, county: string, lat: number, lon: number }[] = []
  const rows: Row[] = []
  let cousubKept = 0
  for (const r of readPipeTable(join(dir, `${VINTAGE}_Gaz_cousubs_national.txt`))) {
    const state = field(r, 'USPS')
    const county = countyName.get(field(r, 'GEOID').slice(0, 5)) ?? ''
    const lat = Number(field(r, 'INTPTLAT'))
    const lon = Number(field(r, 'INTPTLONG'))
    allCousubs.push({ state, county, lat, lon })
    if (!KEEP_COUSUB_FUNCSTAT.has(field(r, 'FUNCSTAT'))) continue
    const { base, type } = splitTypeSuffix(field(r, 'NAME'))
    rows.push({
      name: base,
      state,
      counties: county ? [county] : [],
      type,
      lat,
      lon,
      landSqMi: Number(field(r, 'ALAND_SQMI')),
      kind: 'cousub',
      aliases: aliasesFor(state, base, type)
    })
    cousubKept++
  }

  let placeCount = 0
  let nearestCountyFallbacks = 0
  for (const r of readPipeTable(join(dir, `${VINTAGE}_Gaz_place_national.txt`))) {
    if (DROP_PLACE_FUNCSTAT.has(field(r, 'FUNCSTAT'))) continue
    const state = field(r, 'USPS')
    const { base, type } = splitTypeSuffix(field(r, 'NAME'))
    const lat = Number(field(r, 'INTPTLAT'))
    const lon = Number(field(r, 'INTPTLONG'))
    // Connecticut replaced its counties with planning regions after 2020: drop names that no longer
    // exist and fall back to the nearest county subdivision's county.
    let counties = placeCounties.get(field(r, 'GEOID'))?.filter(c => validCounties.has(`${state}|${c}`))
    if (!counties || counties.length === 0) {
      let best: { county: string, d: number } | undefined
      for (const c of allCousubs) {
        if (c.state !== state) continue
        const d = haversineMiles({ lat, lon }, c)
        if (!best || d < best.d) best = { county: c.county, d }
      }
      counties = best?.county ? [best.county] : []
      nearestCountyFallbacks++
    }
    rows.push({
      name: base,
      state,
      counties,
      type,
      lat,
      lon,
      landSqMi: Number(field(r, 'ALAND_SQMI')),
      kind: 'place',
      aliases: aliasesFor(state, base, type)
    })
    placeCount++
  }

  // Merge duplicates: two entries in one state that share a name (or alias) and whose centres are
  // close are the same town. A New England or New Jersey city is often both a place and a county
  // subdivision; Louisville is both a city and a consolidated metro government. Incorporated places
  // win, then county subdivisions (real governments), then statistical places (CDPs), then the
  // larger area; the loser's names become aliases of the winner.
  const rank = (r: Row) => r.kind === 'cousub' ? 1 : STATISTICAL_PLACE_TYPES.has(r.type) ? 2 : 0
  const preference = [...rows].sort((a, b) => rank(a) - rank(b) || b.landSqMi - a.landSqMi)
  const keptByKey = new Map<string, Row[]>()
  const keys = (row: Row) => [row.name, ...row.aliases].map(n => `${row.state}|${normalizeName(n)}`)
  let duplicates = 0
  const kept: Row[] = []
  for (const row of preference) {
    const twin = keys(row).flatMap(k => keptByKey.get(k) ?? []).find((k) => {
      const reach = Math.max(SAME_TOWN_MILES, Math.sqrt(k.landSqMi / Math.PI))
      return haversineMiles(k, row) < reach
    })
    if (twin) {
      duplicates++
      for (const n of [row.name, ...row.aliases]) {
        if (n !== twin.name && !twin.aliases.includes(n)) twin.aliases.push(n)
      }
      continue
    }
    kept.push(row)
    for (const k of keys(row)) keptByKey.set(k, [...(keptByKey.get(k) ?? []), row])
  }

  kept.sort((a, b) => a.state.localeCompare(b.state) || a.name.localeCompare(b.name)
    || a.kind.localeCompare(b.kind) || a.lat - b.lat)
  const lines = [GAZETTEER_COLUMNS.join('\t')]
  for (const r of kept) {
    const cells = [
      r.name,
      r.state,
      r.counties.join(';'),
      r.type,
      r.lat.toFixed(5),
      r.lon.toFixed(5),
      r.landSqMi.toFixed(2),
      r.kind,
      r.aliases.join(';')
    ]
    if (cells.some(c => c.includes('\t') || c.includes('\n'))) throw new Error(`bad cell in ${r.name}`)
    lines.push(cells.join('\t'))
  }
  const out = resolve(import.meta.dirname, '..', 'assets', 'gazetteer', 'places.tsv.gz')
  const gz = gzipSync(lines.join('\n') + '\n', { level: 9 })
  writeFileSync(out, gz)
  console.log(JSON.stringify({
    places: placeCount,
    cousubsKept: cousubKept,
    duplicatesMerged: duplicates,
    placesWithNearestCountyFallback: nearestCountyFallbacks,
    rows: kept.length,
    bytesGzipped: gz.length,
    out
  }, null, 2))
}

main()
