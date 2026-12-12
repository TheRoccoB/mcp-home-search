// Resolve "Hamilton, NJ" style town names to coordinates using the bundled Gazetteer. When a name
// matches more than one town, the candidates come back with their counties for the model to choose
// from; the resolver never guesses between two towns of the same standing.

import { getGazetteer, placeLabel, type Gazetteer, type Place } from './gazetteer.js'
import { QUERY_TYPE_WORDS, STATISTICAL_PLACE_TYPES, normalizeName } from './normalize.js'
import { STATE_NAMES, stateCode } from './states.js'

export interface TownQuery {
  name: string
  /** Postal code or full state name. */
  state: string
  /** Optional county ("Mercer" or "Mercer County") to pick between towns of the same name. */
  county?: string
}

export interface TownCandidate {
  id: string
  label: string
  name: string
  type: string
  state: string
  counties: string[]
  lat: number
  lon: number
}

export type TownResolution =
  | { status: 'found', query: TownQuery, place: Place, candidate: TownCandidate, alternatives: TownCandidate[] }
  | { status: 'ambiguous', query: TownQuery, candidates: TownCandidate[], message: string }
  | { status: 'not_found', query: TownQuery, suggestions: TownCandidate[], message: string }
  | { status: 'invalid', input: string, message: string }

const MAX_CANDIDATES = 10
const MAX_SUGGESTIONS = 5

const TYPE_WORD_TO_TYPE: Readonly<Record<string, string>> = {
  twp: 'township',
  boro: 'borough',
  cdp: 'CDP'
}

export function toCandidate(place: Place): TownCandidate {
  return {
    id: place.id,
    label: placeLabel(place),
    name: place.name,
    type: place.type,
    state: place.state,
    counties: place.counties,
    lat: place.lat,
    lon: place.lon
  }
}

/**
 * Parse free text into a town query. Accepts "Hamilton, NJ", "Hamilton NJ", "Hamilton, New Jersey",
 * "Hamilton, Mercer County, NJ" and "Hamilton Township, Mercer County, New Jersey".
 */
export function parseTownQuery(input: string): TownQuery | { error: string } {
  const parts = input.split(',').map(p => p.trim()).filter(p => p.length > 0)
  if (parts.length === 0) return { error: 'empty town name' }
  let state: string | undefined
  let name: string
  let county: string | undefined
  if (parts.length >= 2) {
    state = stateCode(parts[parts.length - 1] ?? '')
    if (!state) return { error: `"${parts[parts.length - 1]}" is not a US state; write "Town, ST"` }
    name = parts[0] ?? ''
    if (parts.length >= 3) county = parts.slice(1, -1).join(', ')
    if (parts.length > 3) return { error: 'expected "Town, ST" or "Town, County, ST"' }
  } else {
    // No commas: the state is the last one, two or three words ("Hamilton NJ", "Hamilton New Jersey").
    const words = (parts[0] ?? '').split(/\s+/)
    for (const take of [3, 2, 1]) {
      if (words.length <= take) continue
      const code = stateCode(words.slice(-take).join(' '))
      if (code) {
        state = code
        name = words.slice(0, -take).join(' ')
        break
      }
    }
    if (!state) return { error: `no state in "${input}"; write "Town, ST"` }
    name ??= ''
  }
  return county ? { name, state, county } : { name, state }
}

function countyMatches(place: Place, county: string): boolean {
  const want = normalizeName(county).replace(/ (county|parish|borough|census area|planning region)$/, '')
  return place.counties.some(c =>
    normalizeName(c).replace(/ (county|parish|borough|census area|planning region)$/, '') === want)
}

/** Incorporated places first, then townships and New England towns, then CDPs; larger first. */
function standing(place: Place): number {
  if (place.kind === 'place') return STATISTICAL_PLACE_TYPES.has(place.type) ? 2 : 0
  return 1
}

function byStanding(a: Place, b: Place): number {
  return standing(a) - standing(b) || b.landSqMi - a.landSqMi || a.id.localeCompare(b.id)
}

function levenshtein(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    let rowMin = i
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1))
      cur.push(v)
      rowMin = Math.min(rowMin, v)
    }
    if (rowMin > max) return max + 1
    prev = cur
  }
  return prev[b.length] ?? max + 1
}

function suggestionsFor(gaz: Gazetteer, name: string, state: string): Place[] {
  const want = normalizeName(name)
  const maxEdits = want.length <= 4 ? 1 : 2
  const near = gaz.inState(state).filter((p) => {
    const have = normalizeName(p.name)
    return levenshtein(want, have, maxEdits) <= maxEdits || (want.length >= 4 && have.startsWith(want))
  })
  // Then the same name in other states ("Marfa, NM" → Marfa, TX).
  const elsewhere = gaz.lookup(name).filter(p => p.state !== state)
  return [...near.sort(byStanding), ...elsewhere.sort(byStanding)].slice(0, MAX_SUGGESTIONS)
}

/** Find the candidates for a name; also tries the name without a trailing type word. */
function matchName(gaz: Gazetteer, name: string, state: string): Place[] {
  const direct = gaz.lookup(name, state)
  if (direct.length > 0) return direct
  const lower = name.trim().toLowerCase()
  for (const word of QUERY_TYPE_WORDS) {
    if (!lower.endsWith(` ${word}`)) continue
    const base = name.trim().slice(0, -word.length - 1)
    const all = gaz.lookup(base, state)
    const type = TYPE_WORD_TO_TYPE[word] ?? word
    const typed = all.filter(p => p.type === type || p.type.startsWith(`${type} `))
    return typed.length > 0 ? typed : all
  }
  return []
}

/**
 * Resolve a town. One match: `found`. Several towns of the same standing (two Hamilton townships
 * in New Jersey): `ambiguous`, with candidates and their counties. When exactly one match is an
 * incorporated place and the rest are townships or CDPs ("Springfield, OH": the city and a dozen
 * townships), the city is `found` and the others are listed as `alternatives`.
 */
export function resolveTown(input: string | TownQuery, gaz: Gazetteer = getGazetteer()): TownResolution {
  let query: TownQuery
  if (typeof input === 'string') {
    const parsed = parseTownQuery(input)
    if ('error' in parsed) return { status: 'invalid', input, message: parsed.error }
    query = parsed
  } else {
    const state = stateCode(input.state)
    if (!state) return { status: 'invalid', input: input.state, message: `"${input.state}" is not a US state` }
    query = { ...input, state }
  }
  if (normalizeName(query.name).length === 0) {
    return { status: 'invalid', input: query.name, message: 'empty town name' }
  }
  const stateName = STATE_NAMES[query.state] ?? query.state

  let matches = matchName(gaz, query.name, query.state)
  if (matches.length === 0) {
    return {
      status: 'not_found',
      query,
      suggestions: suggestionsFor(gaz, query.name, query.state).map(toCandidate),
      message: `No town named "${query.name}" in ${stateName}.`
    }
  }
  if (query.county) {
    const inCounty = matches.filter(p => countyMatches(p, query.county ?? ''))
    if (inCounty.length === 0) {
      return {
        status: 'ambiguous',
        query,
        candidates: matches.sort(byStanding).slice(0, MAX_CANDIDATES).map(toCandidate),
        message: `No "${query.name}" in ${query.county}, ${stateName}; these are the towns with that name.`
      }
    }
    matches = inCounty
  }
  matches.sort(byStanding)
  const [first, ...rest] = matches
  if (!first) throw new Error('unreachable')
  const incorporated = matches.filter(p => standing(p) === 0)
  const onlyOneTown = rest.length === 0
  const cityAmongTownships = incorporated.length === 1 && incorporated[0] === first
    && rest.every(p => standing(p) === 2 || /township/.test(p.type))
  if (onlyOneTown || cityAmongTownships) {
    return {
      status: 'found',
      query,
      place: first,
      candidate: toCandidate(first),
      alternatives: rest.slice(0, MAX_CANDIDATES).map(toCandidate)
    }
  }
  return {
    status: 'ambiguous',
    query,
    candidates: matches.slice(0, MAX_CANDIDATES).map(toCandidate),
    message: `${matches.length} towns named "${query.name}" in ${stateName}. Ask which one, or pass the county.`
  }
}
