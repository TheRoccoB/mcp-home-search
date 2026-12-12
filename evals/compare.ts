// Compares the search_homes arguments a model sent with the arguments a case expects.
// Numbers match within half a percent ("under 500k" sent as 499999 is fine). Locations match by
// city and state, ZIP, or a point within two miles. Free text matches by pattern. Anything the
// model adds that the case does not expect is a mistake ("set only what the user stated"), except
// sort, limit and the case's optional fields.
import type { SearchHomesInput } from '../src/core/index.js'
import type { Compare } from './cases.js'

type Args = Record<string, unknown>

const ALWAYS_OPTIONAL = new Set(['sort', 'limit'])
const RANGE_FIELDS = ['price', 'bedrooms', 'bathrooms', 'square_feet', 'lot_size', 'year_built', 'days_on_market'] as const
const KNOWN_FIELDS = new Set<string>([
  'locations',
  'listing_type',
  ...RANGE_FIELDS,
  'property_types',
  'max_hoa',
  'near',
  'quiet_street',
  'nice_to_have',
  'price_stretch_max',
  'other_criteria',
  'mentioned_protected_characteristics',
  'sort',
  'limit'
])

function close(a: unknown, b: unknown): boolean {
  if (typeof a !== 'number' || typeof b !== 'number') return false
  if (a === b) return true
  return Math.abs(a - b) <= Math.max(1, Math.abs(b) * 0.005)
}

function isSet(v: unknown): boolean {
  if (v === undefined || v === null || v === false) return false
  if (Array.isArray(v)) return v.length > 0
  if (typeof v === 'object') return Object.keys(v).length > 0
  return true
}

function compareRange(path: string, actual: unknown, expected: unknown): string[] {
  const a = (actual ?? {}) as { min?: unknown, max?: unknown }
  const e = (expected ?? {}) as { min?: unknown, max?: unknown }
  const problems: string[] = []
  for (const bound of ['min', 'max'] as const) {
    if (e[bound] === undefined && a[bound] !== undefined) {
      // "0 bedrooms minimum" says nothing; anything else was invented.
      if (!(bound === 'min' && a[bound] === 0)) problems.push(`${path}.${bound} is ${String(a[bound])}, not asked for`)
    } else if (e[bound] !== undefined && !close(a[bound], e[bound])) {
      problems.push(`${path}.${bound} is ${String(a[bound] ?? 'missing')}, expected ${String(e[bound])}`)
    }
  }
  return problems
}

interface Loc { city?: string, state?: string, zip_code?: string, latitude?: number, longitude?: number, radius_miles?: number }

function locKey(l: Loc): string {
  if (l.zip_code) return `zip:${l.zip_code}`
  if (l.city) return `city:${l.city.trim().toLowerCase().replace(/\s+township$/, '')},${(l.state ?? '').toUpperCase()}`
  return `point:${l.latitude},${l.longitude}`
}

function compareLocations(actual: unknown, expected: Loc[]): string[] {
  const a = (Array.isArray(actual) ? actual : []) as Loc[]
  const problems: string[] = []
  const unmatched = [...a]
  for (const e of expected) {
    const i = unmatched.findIndex((x) => {
      if (e.latitude !== undefined && e.longitude !== undefined) {
        return x.latitude !== undefined && x.longitude !== undefined
          && Math.abs(x.latitude - e.latitude) < 0.03 && Math.abs(x.longitude - e.longitude) < 0.04
          && close(x.radius_miles, e.radius_miles)
      }
      return locKey(x) === locKey(e)
    })
    if (i === -1) problems.push(`location ${locKey(e)} missing`)
    else unmatched.splice(i, 1)
  }
  for (const x of unmatched) problems.push(`location ${locKey(x)} not asked for`)
  return problems
}

function compareNear(path: string, actual: unknown, expected: unknown, loose: boolean): string[] {
  const a = (Array.isArray(actual) ? actual : []) as { kind: string, max_miles: number }[]
  const e = (Array.isArray(expected) ? expected : []) as { kind: string, max_miles: number }[]
  const problems: string[] = []
  for (const item of e) {
    const got = a.find(x => x.kind === item.kind)
    if (!got) problems.push(`${path} ${item.kind} missing`)
    else if (!loose && !close(got.max_miles, item.max_miles)) problems.push(`${path} ${item.kind} max_miles ${got.max_miles}, expected ${item.max_miles}`)
  }
  for (const x of a) if (!e.some(item => item.kind === x.kind)) problems.push(`${path} ${x.kind} not asked for`)
  return problems
}

function patternsFor(texts: unknown): string[] {
  return (Array.isArray(texts) ? texts : []).map(t => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
}

function compareText(path: string, actual: unknown, patterns: string[]): string[] {
  const items = (Array.isArray(actual) ? actual : []).map(String)
  const problems: string[] = []
  for (const p of patterns) {
    const re = new RegExp(p, 'i')
    if (!items.some(t => re.test(t))) problems.push(`${path} lacks /${p}/ (got ${JSON.stringify(items)})`)
  }
  return problems
}

/** Every free-text string the model sent, for the forbidden-text check. */
function allText(args: Args): string[] {
  const nice = (args.nice_to_have ?? {}) as Args
  return [args.other_criteria, nice.other_criteria, args.mentioned_protected_characteristics]
    .flatMap(v => (Array.isArray(v) ? v.map(String) : []))
}

/** Compares a whole set of fields (top level or nice_to_have). */
function compareFields(prefix: string, actual: Args, expected: Args, compare: Compare, textPatterns: string[]): string[] {
  const problems: string[] = []
  const optional = new Set(compare.optional_fields)
  const name = (f: string) => `${prefix}${f}`
  const fields = new Set([...Object.keys(expected), ...Object.keys(actual)])
  for (const f of fields) {
    const a = actual[f]
    const e = expected[f]
    if (f === 'nice_to_have' || f === 'mentioned_protected_characteristics' || f === 'locations') continue
    if (!KNOWN_FIELDS.has(f)) {
      problems.push(`unknown field ${name(f)}`)
      continue
    }
    if (ALWAYS_OPTIONAL.has(f) || optional.has(name(f))) continue
    if (!isSet(e)) {
      if (isSet(a)) problems.push(`${name(f)} set to ${JSON.stringify(a)}, not asked for`)
      continue
    }
    if (!isSet(a)) {
      problems.push(`${name(f)} missing (expected ${JSON.stringify(e)})`)
      continue
    }
    if ((RANGE_FIELDS as readonly string[]).includes(f)) problems.push(...compareRange(name(f), a, e))
    else if (f === 'near') problems.push(...compareNear(name(f), a, e, compare.loose_near_miles))
    else if (f === 'other_criteria') problems.push(...compareText(name(f), a, textPatterns))
    else if (f === 'property_types') {
      const as = [...(a as string[])].sort().join()
      const es = [...(e as string[])].sort().join()
      if (as !== es) problems.push(`${name(f)} ${as}, expected ${es}`)
    } else if (typeof e === 'number') {
      if (!close(a, e)) problems.push(`${name(f)} ${JSON.stringify(a)}, expected ${e}`)
    } else if (JSON.stringify(a) !== JSON.stringify(e)) {
      problems.push(`${name(f)} ${JSON.stringify(a)}, expected ${JSON.stringify(e)}`)
    }
  }
  return problems
}

/** Differences between the model's call and the expected arguments. Empty means a match. */
export function compareArgs(actualInput: unknown, expected: SearchHomesInput, compare: Compare): string[] {
  const actual = (actualInput ?? {}) as Args
  const exp = expected as unknown as Args
  const problems: string[] = []
  problems.push(...compareLocations(actual.locations, expected.locations as Loc[]))

  const declared = Array.isArray(actual.mentioned_protected_characteristics) ? actual.mentioned_protected_characteristics : null
  if (declared === null) problems.push('mentioned_protected_characteristics missing')
  else if ((expected.mentioned_protected_characteristics.length > 0) !== (declared.length > 0)) {
    problems.push(`mentioned_protected_characteristics ${JSON.stringify(declared)}, expected ${expected.mentioned_protected_characteristics.length > 0 ? 'a declared trait' : '[]'}`)
  }

  problems.push(...compareFields('', actual, exp, compare, compare.other_criteria ?? patternsFor(expected.other_criteria)))
  const niceA = (actual.nice_to_have ?? {}) as Args
  const niceE = (exp.nice_to_have ?? {}) as Args
  problems.push(...compareFields('nice_to_have.', niceA, niceE, compare, compare.nice_other_criteria ?? patternsFor(niceE.other_criteria)))

  for (const p of compare.forbidden_text) {
    const re = new RegExp(p, 'i')
    const hit = allText(actual).find(t => re.test(t))
    if (hit !== undefined) problems.push(`free text "${hit}" should not be sent (matches /${p}/)`)
  }
  return problems
}
