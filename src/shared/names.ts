// Place-name normalization shared by the town list (build script and runtime lookup) and the
// town tag in the search core, so all of them produce the same keys: "St. Louis", "St.Louis",
// "Saint Louis" and "ST LOUIS" all become "saint louis". Pure, no imports.

const WORD_EXPANSIONS: Readonly<Record<string, string>> = {
  st: 'saint',
  ste: 'sainte',
  mt: 'mount',
  ft: 'fort',
  pt: 'point'
}

/**
 * Lowercase, strip accents and apostrophes, turn other punctuation (periods included) into
 * spaces, expand St/Mt/Ft/Pt, collapse spaces.
 */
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

/** Town type words, spelled out, that may end a town's name ("Boise City", "Hamilton Township"); longest first. */
export const TOWN_TYPE_WORDS: readonly string[] = [
  'charter township',
  'township',
  'borough',
  'village',
  'city',
  'town'
]

/** Type words a user may type after a town name ("Hamilton Township, NJ", "Hamilton Twp"). */
export const QUERY_TYPE_WORDS: readonly string[] = [...TOWN_TYPE_WORDS, 'twp', 'boro', 'cdp']

/** A normalized name without one trailing spelled-out type word: "boise city" → "boise". Unchanged when there is none. */
export function withoutTownTypeWord(key: string): string {
  for (const word of TOWN_TYPE_WORDS) {
    if (key.endsWith(` ${word}`)) return key.slice(0, -word.length - 1).trimEnd()
  }
  return key
}
