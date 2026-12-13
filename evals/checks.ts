// Result checks for the deterministic layer. Written separately from the search core on purpose:
// each check reads the arguments and the tool's answer and re-derives what must be true, so a bug
// in the core's filters shows up here instead of being repeated.
import { LOT_SIZE_NOT_APPLICABLE, normalizeCriteria, type NormalizedCriteria, type NumericRange, type SearchHomesInput } from '../src/core/index.js'
import type { SearchHomesToolOutput, SearchWidgetMeta } from '../src/search/index.js'
import type { Expect } from './cases.js'

type Home = NonNullable<SearchHomesToolOutput['homes']>[number]

const EARTH_RADIUS_MILES = 3958.8

function miles(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2
    + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(a)))
}

/** Hard range filters: argument name, the home's field, and the criterion id the core reports. */
const RANGES = [
  ['bedrooms', 'bedrooms'],
  ['bathrooms', 'bathrooms'],
  ['square_feet', 'square_feet'],
  ['lot_size', 'lot_size'],
  ['year_built', 'year_built'],
  ['days_on_market', 'days_on_market']
] as const

/**
 * True when the search names towns only, matched by distance (several towns, or one with a
 * county; no ZIP, point or radius): homes are then tagged by their listing's city and homes listed
 * in another state are removed.
 */
export function namesTownsOnly(c: NormalizedCriteria): boolean {
  const towns = c.locations.every(l => l.city !== undefined && l.radius_miles === undefined)
  return towns && (c.locations.length > 1 || c.locations.some(l => l.county !== undefined))
}

/** Ids of the hard filters a search should apply, in the core's fixed order. */
export function expectedHardIds(c: NormalizedCriteria): string[] {
  const ids = ['location']
  if (namesTownsOnly(c)) ids.push('listing_state')
  if (c.property_types) ids.push('property_types')
  if (c.price) ids.push('price')
  for (const [field] of RANGES) if (c[field]) ids.push(field)
  if (c.max_hoa !== undefined) ids.push('max_hoa')
  return ids
}

/** Ids of the scored criteria a search should report (scored or, when unmeasured, unverified). */
export function expectedSoftIds(c: NormalizedCriteria): string[] {
  const ids: string[] = []
  for (const n of c.near ?? []) ids.push(`near:${n.kind}`)
  if (c.quiet_street) ids.push('quiet_street')
  const nice = c.nice_to_have
  if (nice) {
    for (const f of ['price', 'bedrooms', 'bathrooms', 'square_feet', 'lot_size', 'year_built', 'days_on_market', 'property_types', 'max_hoa'] as const) {
      if (nice[f] !== undefined) ids.push(`nice:${f}`)
    }
    for (const n of nice.near ?? []) ids.push(`nice:near:${n.kind}`)
    if (nice.quiet_street) ids.push('nice:quiet_street')
  }
  return ids
}

/** How far a planned circle's centre may sit from the case's reference centre for that town. */
export const CENTRE_TOLERANCE_MILES = 4
/** Largest radius the planner sends (src/search/locations.ts caps it). */
const MAX_RADIUS_MILES = 100

type ReferenceTown = NonNullable<Expect['reference_towns']>[number]
type Loc = NormalizedCriteria['locations'][number]

function sameName(a: string | null | undefined, b: string | null | undefined): boolean {
  return a !== null && a !== undefined && b !== null && b !== undefined && a.trim().toLowerCase() === b.trim().toLowerCase()
}

/**
 * True when a town can only be checked against a reference centre: it has a radius or a county,
 * or it is one of several locations (the planner then covers the towns with circles). A single
 * town on its own is matched by name, as the listings source matches it.
 */
export function needsReference(loc: Loc, all: readonly Loc[]): boolean {
  return loc.city !== undefined && (loc.radius_miles !== undefined || loc.county !== undefined || all.length > 1)
}

function referenceFor(loc: Loc, refs: readonly ReferenceTown[]): ReferenceTown | undefined {
  return refs.find(r => sameName(r.city, loc.city) && sameName(r.state, loc.state))
}

/** How far from the reference centre a home of this town may lie, or undefined when the case does not say. */
function townReach(loc: Loc, ref: ReferenceTown): number | undefined {
  if (loc.radius_miles !== undefined) return Math.min(MAX_RADIUS_MILES, loc.radius_miles) + CENTRE_TOLERANCE_MILES
  return ref.max_miles
}

/**
 * Problems with the location part of a search, checked against the arguments and the case's own
 * reference centres, never against what the planner chose: each town that needs one has a reference
 * centre, and a planned circle near it (with the requested radius when one was given).
 */
export function locationPlanProblems(c: NormalizedCriteria, refs: readonly ReferenceTown[], areas: SearchWidgetMeta['areas']): string[] {
  const problems: string[] = []
  for (const loc of c.locations) {
    if (!needsReference(loc, c.locations)) continue
    const ref = referenceFor(loc, refs)
    if (!ref) {
      problems.push(`the case has no reference centre for ${loc.city}, ${loc.state}`)
      continue
    }
    if (townReach(loc, ref) === undefined) problems.push(`the case gives no max_miles for ${loc.city}, ${loc.state}`)
    const near = areas.filter(a => miles(a.latitude, a.longitude, ref.latitude, ref.longitude) <= CENTRE_TOLERANCE_MILES)
    if (near.length === 0) problems.push(`no searched circle within ${CENTRE_TOLERANCE_MILES} mi of ${loc.city}, ${loc.state}`)
    if (loc.radius_miles !== undefined) {
      const want = Math.min(MAX_RADIUS_MILES, loc.radius_miles)
      if (!near.some(a => a.radius_miles === want)) {
        problems.push(`no circle of ${want} mi around ${loc.city}, ${loc.state} (got ${near.map(a => a.radius_miles).join(', ') || 'none'})`)
      }
    }
  }
  return problems
}

/** True when the home lies in one of the searched locations, judged from the arguments alone. */
function inSearchedLocation(home: Home, c: NormalizedCriteria, refs: readonly ReferenceTown[]): boolean {
  const at = (lat: number, lng: number, reach: number) =>
    home.latitude !== null && home.longitude !== null && miles(lat, lng, home.latitude, home.longitude) <= reach + 0.01
  return c.locations.some((loc) => {
    // A radius around a ZIP is not supported: only the ZIP is searched.
    if (loc.zip_code !== undefined) return home.zip_code?.slice(0, 5) === loc.zip_code
    if (loc.latitude !== undefined && loc.longitude !== undefined) return at(loc.latitude, loc.longitude, loc.radius_miles ?? 0)
    if (needsReference(loc, c.locations)) {
      const ref = referenceFor(loc, refs)
      const reach = ref ? townReach(loc, ref) : undefined
      return ref !== undefined && reach !== undefined && at(ref.latitude, ref.longitude, reach)
    }
    return sameName(home.city, loc.city) && sameName(home.state, loc.state)
  })
}

function inRange(value: number | null, range: NumericRange): boolean | null {
  if (value === null) return null
  return (range.min === undefined || value >= range.min) && (range.max === undefined || value <= range.max)
}

/** Problems with one home against every hard filter. A missing value is fine only if reported as unknown. */
export function homeProblems(home: Home, c: NormalizedCriteria, refs: readonly ReferenceTown[] = []): string[] {
  const problems: string[] = []
  const label = `${home.id}`
  const unknownOk = (id: string, what: string) => {
    if (!home.unknown.includes(id)) problems.push(`${label}: ${what} is missing but not reported as unknown`)
  }

  // Location: judged from the arguments and the case's reference centres, not the planned circles.
  if (!inSearchedLocation(home, c, refs)) problems.push(`${label}: outside every searched location (${home.city}, ${home.state} ${home.zip_code})`)

  // Named towns: no home listed in another state; a home is tagged exactly when its listing gives
  // a city other than every named town.
  if (namesTownsOnly(c)) {
    const states = c.locations.map(l => l.state?.toUpperCase())
    if (home.state === null) unknownOk('listing_state', 'state')
    else if (!states.includes(home.state.toUpperCase())) problems.push(`${label}: listed in ${home.state}, not in ${states.join(' or ')}`)
    const named = home.city !== null && home.city.trim() !== '' && c.locations.some(l => sameName(l.city, home.city))
    const tag = home.outside_named_towns
    if (home.city === null || home.city.trim() === '' || named) {
      if (tag) problems.push(`${label}: tagged as listed in ${tag.listed_city} though its listing gives ${home.city ?? 'no city'}`)
    } else if (!tag) {
      problems.push(`${label}: listed in ${home.city}, not a named town, but not tagged`)
    } else if (tag.listed_city !== home.city) {
      problems.push(`${label}: tag says listed in ${tag.listed_city}, listing gives ${home.city}`)
    } else if (tag.nearest_town !== null && !c.locations.some(l => sameName(l.city, tag.nearest_town))) {
      problems.push(`${label}: tag names ${tag.nearest_town}, not a named town`)
    }
  } else if (home.outside_named_towns) {
    problems.push(`${label}: tagged outside named towns on a search that names none by distance`)
  }

  if (c.property_types) {
    if (home.property_type === null) unknownOk('property_types', 'property type')
    else if (!c.property_types.includes(home.property_type as never)) problems.push(`${label}: property type ${home.property_type} not in ${c.property_types.join(', ')}`)
  }

  if (c.price) {
    const ceiling = c.price_stretch_max ?? c.price.max
    const ok = inRange(home.price, { min: c.price.min, max: ceiling })
    if (ok === null) unknownOk('price', 'price')
    else if (!ok) problems.push(`${label}: price ${home.price} outside ${c.price.min ?? 0} to ${ceiling ?? 'any'}`)
    const shouldStretch = home.price !== null && c.price.max !== undefined && c.price_stretch_max !== undefined && home.price > c.price.max
    if (home.stretch_price !== shouldStretch) problems.push(`${label}: stretch_price is ${home.stretch_price}, expected ${shouldStretch}`)
  } else if (home.stretch_price) {
    problems.push(`${label}: stretch_price set with no price filter`)
  }

  for (const [field, id] of RANGES) {
    const range = c[field]
    if (!range) continue
    // Lot size does not apply to condos and apartments: kept unchecked, and must say so.
    if (field === 'lot_size' && LOT_SIZE_NOT_APPLICABLE.some(t => t === home.property_type)) {
      if (!home.not_applicable.includes(id)) problems.push(`${label}: lot size kept for a ${home.property_type} but not reported as not applicable`)
      continue
    }
    if (home.not_applicable.includes(id)) problems.push(`${label}: ${field} reported as not applicable to a ${home.property_type ?? 'home of unknown type'}`)
    const ok = inRange(home[field], range)
    if (ok === null) unknownOk(id, field)
    else if (!ok) problems.push(`${label}: ${field} ${home[field]} outside ${range.min ?? 'any'} to ${range.max ?? 'any'}`)
  }

  if (c.max_hoa !== undefined) {
    if (home.hoa_fee === null) unknownOk('max_hoa', 'HOA fee')
    else if (home.hoa_fee > c.max_hoa) problems.push(`${label}: HOA ${home.hoa_fee} above ${c.max_hoa}`)
  }

  for (const n of c.near ?? []) {
    const d = home.distances.find(x => x.kind === n.kind)
    if (!d) problems.push(`${label}: no distance for near ${n.kind}`)
    else if (d.miles !== null && d.met !== (d.miles <= n.max_miles)) problems.push(`${label}: near ${n.kind} met=${d.met} for ${d.miles} mi (max ${n.max_miles})`)
  }
  return problems
}

export interface CheckInput {
  args: SearchHomesInput
  expect: Expect
  out: SearchHomesToolOutput
  meta: SearchWidgetMeta
}

/** Every problem with one tool answer. An empty list means the case passed. */
export function checkResult({ args, expect, out, meta }: CheckInput): string[] {
  const problems: string[] = []
  if (out.status !== expect.status) problems.push(`status ${out.status}${out.reason ? ` (${out.reason})` : ''}, expected ${expect.status}`)
  if (expect.reason && out.reason !== expect.reason) problems.push(`reason ${out.reason}, expected ${expect.reason}`)
  if (out.status !== 'ok') {
    if (!out.message) problems.push('no message for the user')
    if (out.homes !== undefined) problems.push('homes returned on a search that did not run')
    if (meta.homes.length > 0) problems.push('widget homes returned on a search that did not run')
    return problems
  }
  if (expect.status !== 'ok') return problems

  const c = normalizeCriteria(args)
  const homes = out.homes ?? []
  const report = out.criteria_report
  const funnel = out.funnel
  if (!report || !funnel || !out.applied_filters || out.total_found === undefined) {
    return [...problems, 'ok answer without homes, criteria_report, funnel, applied_filters or total_found']
  }

  // Every returned home against every hard filter.
  const refs = expect.reference_towns ?? []
  problems.push(...locationPlanProblems(c, refs, meta.areas))
  for (const home of homes) problems.push(...homeProblems(home, c, refs))
  if (homes.length > c.limit) problems.push(`${homes.length} homes returned, limit ${c.limit}`)
  if (out.returned !== homes.length) problems.push(`returned ${out.returned} but ${homes.length} homes listed`)
  if (meta.homes.map(h => h.id).join() !== homes.map(h => h.id).join()) problems.push('widget homes differ from model homes')
  if (expect.min_homes !== undefined && homes.length < expect.min_homes) problems.push(`${homes.length} homes, expected at least ${expect.min_homes}`)
  if (expect.max_homes !== undefined && homes.length > expect.max_homes) problems.push(`${homes.length} homes, expected at most ${expect.max_homes}`)
  for (const pattern of expect.notices ?? []) {
    if (!(out.notices ?? []).some(n => new RegExp(pattern, 'i').test(n))) problems.push(`no notice matching /${pattern}/`)
  }
  if (expect.stretch_present && !homes.some(h => h.stretch_price)) problems.push('no stretch-price home returned')
  for (const want of expect.unverified ?? []) {
    const u = report?.unverified.find(x => x.label === want.label)
    if (!u) problems.push(`"${want.label}" not reported as unverified`)
    else if (!new RegExp(want.reason, 'i').test(u.reason)) problems.push(`"${want.label}" unverified because "${u.reason}", expected /${want.reason}/`)
  }

  // Report: hard filters applied in order; scored criteria scored (or unverified with a reason); free text unverified.
  const hardIds = expectedHardIds(c)
  const applied = report.applied.map(a => a.id)
  if (applied.join() !== hardIds.join()) problems.push(`applied ${applied.join() || '(none)'}, expected ${hardIds.join()}`)
  const softIds = expectedSoftIds(c)
  const scored = report.scored.map(s => s.id)
  const unverifiedIds = report.unverified.map(u => u.id)
  for (const id of softIds) {
    if (!scored.includes(id) && !unverifiedIds.includes(id)) problems.push(`scored criterion ${id} missing from the report`)
  }
  for (const s of report.scored) {
    if (s.measured.length !== homes.length) problems.push(`scored ${s.id} has ${s.measured.length} values for ${homes.length} homes`)
  }
  const free: [string, boolean][] = [
    ...(c.other_criteria ?? []).map(t => [t, false] as [string, boolean]),
    ...(c.nice_to_have?.other_criteria ?? []).map(t => [t, true] as [string, boolean])
  ]
  for (const [text, preference] of free) {
    const u = report.unverified.find(x => x.label === text)
    if (!u) problems.push(`free-text criterion "${text}" not reported as unverified`)
    else if (u.preference !== preference) problems.push(`"${text}" preference ${u.preference}, expected ${preference}`)
    else if (!u.reason) problems.push(`"${text}" unverified with no reason`)
    const line = `${preference ? 'Nice to have, not verified' : 'Not verified'}: ${text}`
    if (!out.applied_filters.lines.includes(line)) problems.push(`applied_filters lacks "${line}"`)
  }

  // Funnel: one step per hard filter, each count consistent with the one before it.
  const steps = funnel.hard
  if (steps.map(s => s.id).join() !== hardIds.join()) problems.push(`funnel steps ${steps.map(s => s.id).join()}, expected ${hardIds.join()}`)
  let before = funnel.fetched
  for (const s of steps) {
    if (s.remaining + s.removed !== before) problems.push(`funnel ${s.id}: ${s.remaining} + ${s.removed} removed != ${before} before`)
    if (s.unknown_kept > s.remaining) problems.push(`funnel ${s.id}: unknown_kept above remaining`)
    if (s.missing_removed > s.removed) problems.push(`funnel ${s.id}: missing_removed above removed`)
    if (s.not_applicable_kept + s.unknown_kept > s.remaining) problems.push(`funnel ${s.id}: not_applicable_kept and unknown_kept above remaining`)
    if (s.not_applicable_kept > 0 && s.id !== 'lot_size') problems.push(`funnel ${s.id}: not_applicable_kept on a filter that always applies`)
    before = s.remaining
  }
  if (before !== out.total_found) problems.push(`total_found ${out.total_found}, funnel ends at ${before}`)
  if (homes.length !== Math.min(out.total_found, c.limit)) problems.push(`${homes.length} homes for total_found ${out.total_found} and limit ${c.limit}`)
  // The model-visible count must be the one the widget shows: total_found matched, homes.length shown.
  // When some matches are listed in nearby cities the sentence splits the count; the parts must add
  // up, and must be there whenever a returned home is tagged.
  let summary = out.summary ?? ''
  const num = (t: string | undefined) => Number((t ?? '0').replace(/,/g, ''))
  const split = /: ([\d,]+) listed in [^,]+(?:, [^,]+)*?, ([\d,]+) listed in (?:a )?nearby cit(?:y|ies)(?:, ([\d,]+) with no city listed)?/.exec(summary)
  const taggedShown = homes.filter(h => h.outside_named_towns).length
  if (split) {
    const parts = [num(split[1]), num(split[2]), num(split[3])]
    if (parts[0]! + parts[1]! + parts[2]! !== out.total_found) problems.push(`summary split ${parts.join(' + ')} does not add up to ${out.total_found}`)
    if (parts[1]! < taggedShown) problems.push(`summary says ${parts[1]} listed in nearby cities, but ${taggedShown} returned homes are tagged`)
    summary = summary.replace(split[0], '')
  } else if (taggedShown > 0) {
    problems.push(`${taggedShown} returned homes are listed in nearby cities but the summary does not say so`)
  }
  if (out.listings_service_failed === 'part' && !/partial/i.test(out.summary ?? '')) problems.push('results are partial but the summary does not say so')
  const counts = summary.match(/\d[\d,]*/g)?.map(n => Number(n.replace(/,/g, ''))) ?? []
  const expectedCounts = out.total_found === 0 ? [] : homes.length < out.total_found ? [out.total_found, homes.length] : [out.total_found]
  if (!expectedCounts.every(n => counts.includes(n)) || counts.some(n => !expectedCounts.includes(n))) {
    problems.push(`summary "${out.summary}" does not state ${expectedCounts.join(' and ') || 'no matches'}`)
  }
  const softFunnel = funnel.soft.map(s => s.id)
  for (const id of scored) if (!softFunnel.includes(id)) problems.push(`scored ${id} missing from the funnel`)
  for (const s of funnel.soft) {
    if (s.met + s.not_met + s.unknown !== out.total_found) problems.push(`funnel ${s.id}: counts do not add up to total_found`)
  }
  return problems
}
