// Input contract for the `search_homes` tool: zod schemas, the TypeScript types inferred from them,
// and the constants they are built from. Every later package imports these, so field names are the
// tool's public argument names (snake_case) and each field carries a description the model reads.
//
// No I/O here. Cross-field rules live in `superRefine` so the JSON Schema stays plain, and the same
// rules are checked again by `normalizeCriteria` (src/core/normalize.ts).
import { z } from 'zod'

/** `sale` searches homes for sale; `rent` searches long-term rentals. */
export const LISTING_TYPES = ['sale', 'rent'] as const
export type ListingType = (typeof LISTING_TYPES)[number]

/** Property types, spelled exactly as RentCast spells them (its filter is case-sensitive). */
export const PROPERTY_TYPES = [
  'Single Family',
  'Condo',
  'Townhouse',
  'Manufactured',
  'Multi-Family',
  'Apartment',
  'Land'
] as const
export type PropertyType = (typeof PROPERTY_TYPES)[number]

/**
 * Kinds of place a home can be near. Enrichment (src/enrich) maps each kind to OpenStreetMap tags
 * and measures the straight-line distance from the home to the nearest one.
 */
export const PLACE_KINDS = [
  'park',
  'playground',
  'grocery',
  'transit_stop',
  'school',
  'hospital',
  'pharmacy',
  'library'
] as const
export type PlaceKind = (typeof PLACE_KINDS)[number]

/** Sort orders. `best_match` ranks by how many scored criteria a home meets. */
export const SORT_ORDERS = ['best_match', 'price_asc', 'price_desc', 'newest', 'largest'] as const
export type SortOrder = (typeof SORT_ORDERS)[number]

export const DEFAULT_SORT: SortOrder = 'best_match'
export const DEFAULT_LIMIT = 10
export const MAX_LIMIT = 50
/** Largest radius a search may ask for, in miles. */
export const MAX_RADIUS_MILES = 100
/** Most locations one search may name. The planner (src/places) makes at most this many requests. */
export const MAX_LOCATIONS = 3
/** Largest `max_miles` for a `near` item. */
export const MAX_NEAR_MILES = 25
export const MAX_FREE_TEXT_CRITERIA = 20
export const MAX_FREE_TEXT_LENGTH = 200

export const ListingTypeSchema = z.enum(LISTING_TYPES).describe(
  '"sale" for homes for sale, "rent" for long-term rentals.'
)

export const PropertyTypeSchema = z.enum(PROPERTY_TYPES)

export const PlaceKindSchema = z.enum(PLACE_KINDS)

export const SortOrderSchema = z.enum(SORT_ORDERS)

/**
 * One place to search. Give exactly one of: `city` with `state`, `zip_code`, or `latitude` with
 * `longitude` (which also needs `radius_miles`). `radius_miles` may be added to a city or ZIP to
 * widen the search around it.
 */
export const LocationSchema = z
  .object({
    city: z.string().trim().min(1).max(80).optional()
      .describe('City or town name, e.g. "Austin". Needs `state`.'),
    state: z.string().trim().regex(/^[A-Za-z]{2}$/, 'Use the two-letter state code, e.g. "TX".').optional()
      .describe('Two-letter US state code, e.g. "TX". Needed with `city`.'),
    county: z.string().trim().min(1).max(80).optional()
      .describe('County, only to tell apart towns with the same name in one state (e.g. "Mercer" for Hamilton, NJ). Use with `city`.'),
    zip_code: z.string().trim().regex(/^\d{5}$/, 'Use a five-digit ZIP code.').optional()
      .describe('Five-digit US ZIP code. Use instead of city and state.'),
    latitude: z.number().min(-90).max(90).optional()
      .describe('Latitude of the centre of a radius search. Needs `longitude` and `radius_miles`.'),
    longitude: z.number().min(-180).max(180).optional()
      .describe('Longitude of the centre of a radius search. Needs `latitude` and `radius_miles`.'),
    radius_miles: z.number().positive().max(MAX_RADIUS_MILES).optional()
      .describe(`Search radius in miles, up to ${MAX_RADIUS_MILES}. Required with latitude and longitude; optional with a city or ZIP.`)
  })
  .strict()
  .superRefine((loc, ctx) => {
    for (const message of locationProblems(loc)) ctx.addIssue({ code: 'custom', message })
  })
  .describe('A place to search: city and state, a ZIP code, or a point with a radius.')
export type Location = z.output<typeof LocationSchema>

/** Returns what is wrong with a location, or an empty list. Shared by the schema and `normalizeCriteria`. */
export function locationProblems(loc: Location): string[] {
  const problems: string[] = []
  const hasCity = loc.city !== undefined
  const hasState = loc.state !== undefined
  const hasZip = loc.zip_code !== undefined
  const hasLat = loc.latitude !== undefined
  const hasLng = loc.longitude !== undefined
  const forms = [hasCity || hasState, hasZip, hasLat || hasLng].filter(Boolean).length
  if (forms === 0) problems.push('Give a city and state, a ZIP code, or latitude and longitude with a radius.')
  if (forms > 1) problems.push('Give only one of: city and state, ZIP code, or latitude and longitude.')
  if (hasCity !== hasState) problems.push('City and state go together, e.g. city "Austin", state "TX".')
  if (loc.county !== undefined && !hasCity) problems.push('county goes with a city and state.')
  if (hasLat !== hasLng) problems.push('Latitude and longitude go together.')
  if (hasLat && hasLng && loc.radius_miles === undefined) {
    problems.push('A latitude and longitude search needs radius_miles.')
  }
  return problems
}

interface RangeOptions {
  /** What the numbers measure, used in descriptions, e.g. "price in US dollars". */
  measure: string
  int?: boolean
  min?: number
  max?: number
}

/** A `{ min, max }` range. Both bounds are inclusive; at least one is required. */
function rangeSchema(opts: RangeOptions) {
  let bound = z.number()
  if (opts.int) bound = bound.int()
  if (opts.min !== undefined) bound = bound.min(opts.min)
  if (opts.max !== undefined) bound = bound.max(opts.max)
  return z
    .object({
      min: bound.optional().describe(`Lowest ${opts.measure} wanted (inclusive).`),
      max: bound.optional().describe(`Highest ${opts.measure} wanted (inclusive).`)
    })
    .strict()
    .superRefine((range, ctx) => {
      if (range.min === undefined && range.max === undefined) {
        ctx.addIssue({ code: 'custom', message: 'Give min, max or both, or leave the range out.' })
      }
      if (range.min !== undefined && range.max !== undefined && range.min > range.max) {
        ctx.addIssue({ code: 'custom', message: 'min must not be greater than max.' })
      }
    })
}

/** A numeric range with optional inclusive bounds. */
export interface NumericRange {
  min?: number | undefined
  max?: number | undefined
}

export const PriceRangeSchema = rangeSchema({ measure: 'price in US dollars (monthly rent for rentals)', min: 0 })
  .describe('Price in US dollars. For rentals this is the monthly rent.')
export const BedroomsRangeSchema = rangeSchema({ measure: 'number of bedrooms', int: true, min: 0, max: 20 })
  .describe('Bedrooms. 0 means a studio.')
export const BathroomsRangeSchema = rangeSchema({ measure: 'number of bathrooms', min: 0, max: 20 })
  .describe('Bathrooms; half baths count as 0.5.')
export const SquareFeetRangeSchema = rangeSchema({ measure: 'interior size in square feet', min: 0 })
  .describe('Interior living area in square feet.')
export const LotSizeRangeSchema = rangeSchema({ measure: 'lot size in square feet', min: 0 })
  .describe('Lot size in square feet (one acre is 43,560 square feet).')
export const YearBuiltRangeSchema = rangeSchema({ measure: 'year built', int: true, min: 1600, max: 2100 })
  .describe('Year the home was built.')
export const DaysOnMarketRangeSchema = rangeSchema({ measure: 'number of days on the market', int: true, min: 0 })
  .describe('Days since the listing went on the market.')

/** "Within `max_miles` of a `kind` of place." Scored, never used to drop homes. */
export const NearSchema = z
  .object({
    kind: PlaceKindSchema.describe('Kind of place.'),
    max_miles: z.number().positive().max(MAX_NEAR_MILES)
      .describe(`Straight-line distance in miles, up to ${MAX_NEAR_MILES}. Use 0.5 for "walking distance" when the user gives no number.`)
  })
  .strict()
export type Near = z.output<typeof NearSchema>

const freeText = z.string().trim().min(1).max(MAX_FREE_TEXT_LENGTH)

const otherCriteriaSchema = z
  .array(freeText)
  .max(MAX_FREE_TEXT_CRITERIA)
  .describe('Criteria in the user\'s own words that fit no other field, e.g. "pool", "basement", "fenced yard". '
    + 'They are reported back as unverified; they never remove homes.')

const propertyTypesSchema = z
  .array(PropertyTypeSchema)
  .min(1)
  .max(PROPERTY_TYPES.length)
  .describe('Property types to include. Leave out to include every type.')

const maxHoaSchema = z
  .number()
  .min(0)
  .describe('Highest monthly HOA fee in US dollars. Checked by this server, not by the listings source.')

const quietStreetSchema = z
  .boolean()
  .describe('true when the user wants a quiet street: measured from the road the home is on and the distance to the nearest major road. Leave out otherwise.')

const nearListSchema = z
  .array(NearSchema)
  .max(PLACE_KINDS.length)
  .describe('Places the home should be near. Distances are measured and scored; they never remove homes.')

/**
 * Criteria the user would like but does not require. Every field is scored (or reported as
 * unverified) and none of them removes a home.
 */
export const NiceToHaveSchema = z
  .object({
    price: PriceRangeSchema.optional()
      .describe('Only a second, optional price preference the user named. The budget goes in the top-level price, '
        + 'a stretch in price_stretch_max; leave this out for those.'),
    bedrooms: BedroomsRangeSchema.optional(),
    bathrooms: BathroomsRangeSchema.optional(),
    square_feet: SquareFeetRangeSchema.optional(),
    lot_size: LotSizeRangeSchema.optional(),
    year_built: YearBuiltRangeSchema.optional(),
    days_on_market: DaysOnMarketRangeSchema.optional(),
    property_types: propertyTypesSchema.optional(),
    max_hoa: maxHoaSchema.optional(),
    near: nearListSchema.optional(),
    quiet_street: quietStreetSchema.optional(),
    other_criteria: otherCriteriaSchema.optional()
  })
  .strict()
  .describe('Preferences the user marked as optional ("would be nice", "ideally", "bonus if"). '
    + 'Same fields as the requirements; they rank homes and never remove any.')
export type NiceToHave = z.output<typeof NiceToHaveSchema>

/**
 * The full `search_homes` input. Every call carries the whole search: the server keeps nothing
 * between calls.
 */
export const SearchHomesInputSchema = z
  .object({
    locations: z
      .array(LocationSchema)
      .min(1)
      .max(MAX_LOCATIONS)
      .describe(`Where to search: one to ${MAX_LOCATIONS} places. Name each town the user lists as its own entry.`),
    listing_type: ListingTypeSchema,
    price: PriceRangeSchema.optional()
      .describe('The budget. max: the user\'s budget ceiling, even when worded softly ("ideally no more than 450k"). '
        + 'min: only for an explicit range ("between 700k and 1.1M") or when cheaper homes are ruled out; the low end of a '
        + 'rough budget ("in the $300s") is not a minimum. For rentals, the monthly rent.'),
    bedrooms: BedroomsRangeSchema.optional(),
    bathrooms: BathroomsRangeSchema.optional(),
    square_feet: SquareFeetRangeSchema.optional(),
    lot_size: LotSizeRangeSchema.optional(),
    year_built: YearBuiltRangeSchema.optional(),
    days_on_market: DaysOnMarketRangeSchema.optional(),
    property_types: propertyTypesSchema.optional(),
    max_hoa: maxHoaSchema.optional(),
    near: nearListSchema.optional(),
    quiet_street: quietStreetSchema.optional(),
    nice_to_have: NiceToHaveSchema.optional(),
    price_stretch_max: z
      .number()
      .positive()
      .optional()
      .describe('A higher ceiling the user would go to for the right home ("up to 500k for the perfect one", '
        + '"absolute top price"). Needs price.max (the normal budget) and must be above it. Homes between the two are '
        + 'kept and labelled as a stretch. Never express a stretch as a nice_to_have price.'),
    other_criteria: otherCriteriaSchema.optional(),
    mentioned_protected_characteristics: z
      .array(freeText)
      .max(10)
      .describe('Required; [] when none. List any protected characteristic (race, color, religion, national origin, sex, '
        + 'disability, familial status and the like) the user used to choose or avoid an area or its residents. '
        + 'Do not list household facts used only as context ("3 adults", "VA loan"), accessibility features of the home, '
        + 'lawful 55+ housing, or place names that contain such words.'),
    sort: SortOrderSchema.optional()
      .describe(`Result order. Defaults to "${DEFAULT_SORT}" (homes meeting the most preferences first).`),
    limit: z.number().int().min(1).max(MAX_LIMIT).optional()
      .describe(`How many homes to return, 1 to ${MAX_LIMIT}. Defaults to ${DEFAULT_LIMIT}.`)
  })
  .strict()
  .superRefine((input, ctx) => {
    for (const problem of crossFieldProblems(input)) {
      ctx.addIssue({ code: 'custom', message: problem.message, path: problem.path })
    }
  })
  .describe('A complete home search. Set only the filters the user stated.')

/** What the model sends (before defaults). */
export type SearchHomesInput = z.input<typeof SearchHomesInputSchema>
/** A parsed, valid search (defaults not yet applied; see `NormalizedCriteria`). */
export type SearchCriteria = z.output<typeof SearchHomesInputSchema>

interface Problem {
  message: string
  path: (string | number)[]
}

/** Rules that span fields. Shared by the schema and `normalizeCriteria`. */
export function crossFieldProblems(input: Pick<SearchCriteria, 'price' | 'price_stretch_max'>): Problem[] {
  const problems: Problem[] = []
  if (input.price_stretch_max !== undefined) {
    const max = input.price?.max
    if (max === undefined) {
      problems.push({ message: 'price_stretch_max needs price.max as the normal ceiling.', path: ['price_stretch_max'] })
    } else if (input.price_stretch_max <= max) {
      problems.push({ message: 'price_stretch_max must be above price.max.', path: ['price_stretch_max'] })
    }
  }
  return problems
}
