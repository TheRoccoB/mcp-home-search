// US states, DC and Puerto Rico: postal code and full name. The Gazetteer covers exactly these.

export const STATE_NAMES: Readonly<Record<string, string>> = {
  AL: 'Alabama',
  AK: 'Alaska',
  AZ: 'Arizona',
  AR: 'Arkansas',
  CA: 'California',
  CO: 'Colorado',
  CT: 'Connecticut',
  DE: 'Delaware',
  DC: 'District of Columbia',
  FL: 'Florida',
  GA: 'Georgia',
  HI: 'Hawaii',
  ID: 'Idaho',
  IL: 'Illinois',
  IN: 'Indiana',
  IA: 'Iowa',
  KS: 'Kansas',
  KY: 'Kentucky',
  LA: 'Louisiana',
  ME: 'Maine',
  MD: 'Maryland',
  MA: 'Massachusetts',
  MI: 'Michigan',
  MN: 'Minnesota',
  MS: 'Mississippi',
  MO: 'Missouri',
  MT: 'Montana',
  NE: 'Nebraska',
  NV: 'Nevada',
  NH: 'New Hampshire',
  NJ: 'New Jersey',
  NM: 'New Mexico',
  NY: 'New York',
  NC: 'North Carolina',
  ND: 'North Dakota',
  OH: 'Ohio',
  OK: 'Oklahoma',
  OR: 'Oregon',
  PA: 'Pennsylvania',
  PR: 'Puerto Rico',
  RI: 'Rhode Island',
  SC: 'South Carolina',
  SD: 'South Dakota',
  TN: 'Tennessee',
  TX: 'Texas',
  UT: 'Utah',
  VT: 'Vermont',
  VA: 'Virginia',
  WA: 'Washington',
  WV: 'West Virginia',
  WI: 'Wisconsin',
  WY: 'Wyoming'
}

// Abbreviations from newspaper style ("N.J.", "Tex.", "Calif.") and other common short forms,
// written without dots or spaces: stateCode strips those before looking them up.
const ABBREVIATIONS: Readonly<Record<string, string>> = {
  ala: 'AL',
  ariz: 'AZ',
  ark: 'AR',
  calif: 'CA',
  cal: 'CA',
  colo: 'CO',
  conn: 'CT',
  del: 'DE',
  fla: 'FL',
  ill: 'IL',
  ind: 'IN',
  kan: 'KS',
  kans: 'KS',
  mass: 'MA',
  mich: 'MI',
  minn: 'MN',
  miss: 'MS',
  mont: 'MT',
  neb: 'NE',
  nebr: 'NE',
  nev: 'NV',
  nmex: 'NM',
  okla: 'OK',
  ore: 'OR',
  oreg: 'OR',
  pa: 'PA',
  penn: 'PA',
  penna: 'PA',
  tenn: 'TN',
  tex: 'TX',
  wash: 'WA',
  wva: 'WV',
  wis: 'WI',
  wisc: 'WI',
  wyo: 'WY',
  washingtondc: 'DC'
}

const BY_NAME = new Map<string, string>(
  Object.entries(STATE_NAMES).map(([code, name]) => [name.toLowerCase(), code])
)

/**
 * Postal code for "NJ", "nj", "N.J.", "New Jersey", "Tex." or "Calif."; undefined when not a state.
 */
export function stateCode(input: string): string | undefined {
  const trimmed = input.trim().replace(/\s+/g, ' ').toLowerCase()
  const byName = BY_NAME.get(trimmed)
  if (byName) return byName
  // "N.J." → "nj", "W. Va." → "wva", "Washington D.C." → "washingtondc".
  const compact = trimmed.replace(/[.\s]/g, '')
  const upper = compact.toUpperCase()
  if (upper.length === 2 && upper in STATE_NAMES) return upper
  return ABBREVIATIONS[compact]
}
