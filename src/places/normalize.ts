// Name normalization shared by the data build script and the runtime lookup, so both sides
// produce the same keys: "St. Louis", "Saint Louis" and "ST LOUIS" all become "saint louis".

const WORD_EXPANSIONS: Readonly<Record<string, string>> = {
  st: 'saint',
  ste: 'sainte',
  mt: 'mount',
  ft: 'fort',
  pt: 'point'
}

/** Lowercase, strip accents and punctuation, expand St/Mt/Ft/Pt, collapse spaces. */
export function normalizeName(name: string): string {
  const words = name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(w => w.length > 0)
  return words.map(w => WORD_EXPANSIONS[w] ?? w).join(' ')
}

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

/** Type words a user may type after a town name ("Hamilton Township, NJ"). */
export const QUERY_TYPE_WORDS: readonly string[] = [
  'charter township',
  'township',
  'twp',
  'borough',
  'boro',
  'village',
  'city',
  'town',
  'cdp'
]

/** Place types that are statistical areas, not incorporated towns. */
export const STATISTICAL_PLACE_TYPES: ReadonlySet<string> = new Set(['CDP', 'comunidad', 'zona urbana'])
