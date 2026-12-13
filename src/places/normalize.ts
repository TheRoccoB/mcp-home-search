// Census name handling for the town list. The name key (normalizeName) and the type words a user
// may type live in src/shared/names.ts, shared with the search core's town tag.

export { normalizeName } from '../shared/names.js'

/**
 * Words the Census appends to a name to give its legal or statistical type ("Abbeville city",
 * "Hamilton township", "Abanda CDP"), longest first so "charter township" wins over "township".
 */
export const TYPE_SUFFIXES: readonly string[] = [
  'metropolitan government (balance)',
  'consolidated government (balance)',
  'unified government (balance)',
  'metro government (balance)',
  'metropolitan government',
  'consolidated government',
  'unified government',
  'city and borough',
  'charter township',
  'city (balance)',
  'urban county',
  'municipality',
  'zona urbana',
  'corporation',
  'plantation',
  'comunidad',
  '(balance)',
  'township',
  'borough',
  'village',
  'city',
  'town',
  'CDP'
]

/** Split a Census name into its base name and type: "Hamilton township" → ["Hamilton", "township"]. */
export function splitTypeSuffix(censusName: string): { base: string, type: string } {
  for (const suffix of TYPE_SUFFIXES) {
    if (censusName.endsWith(` ${suffix}`)) {
      return { base: censusName.slice(0, -suffix.length - 1).trim(), type: suffix }
    }
  }
  return { base: censusName, type: '' }
}

export { QUERY_TYPE_WORDS } from '../shared/names.js'

/** Place types that are statistical areas, not incorporated towns. */
export const STATISTICAL_PLACE_TYPES: ReadonlySet<string> = new Set(['CDP', 'comunidad', 'zona urbana'])
