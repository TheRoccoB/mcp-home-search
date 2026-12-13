// Splits a search into hard filters (remove homes), scored criteria (rank homes, never remove any)
// and unverified criteria (reported, not checked). Pure: each criterion carries the function that
// checks or measures it, and nothing here reads anything outside its arguments.
import { formatMiles, formatMoney, joinOr, placeName, rangeLabel, type RangeField } from './format.js'
import { milesBetween } from './geo.js'
import type { EnrichmentData, EnrichmentKey, HomeEnrichment, Listing, NamedTown, SearchArea } from './listing.js'
import type { NormalizedCriteria } from './normalize.js'
import type { FilterStage, OutsideNamedTowns, ScoreSource, UnverifiedCriterion } from './output.js'
import type { Location, Near, NiceToHave, NumericRange, PlaceKind, PropertyType } from './schema.js'

/** Hard filters, in the fixed order the funnel applies them. */
export const HARD_CRITERIA = [
  'location',
  'listing_state',
  'property_types',
  'price',
  'bedrooms',
  'bathrooms',
  'square_feet',
  'lot_size',
  'year_built',
  'days_on_market',
  'max_hoa'
] as const
export type HardCriterionId = (typeof HARD_CRITERIA)[number]

/**
 * Hard filters the listings source (RentCast) could apply itself. `max_hoa` always runs locally.
 * Only `SENT_TO_SOURCE` are actually sent; the rest run on this server so the funnel counts them.
 */
export const REMOTE_CAPABLE_CRITERIA: ReadonlySet<HardCriterionId> = new Set<HardCriterionId>([
  'location',
  'property_types',
  'price',
  'bedrooms',
  'bathrooms',
  'square_feet',
  'lot_size',
  'year_built',
  'days_on_market'
])

/**
 * Hard filters sent to the listings source: the location and the price range (up to the stretch
 * ceiling). Everything else is checked on this server (src/search/queries.ts).
 */
export const SENT_TO_SOURCE: ReadonlySet<HardCriterionId> = new Set<HardCriterionId>(['location', 'price'])

/** Weight of a stated requirement that is scored (`near`, `quiet_street`) in a home's score. */
export const REQUIREMENT_WEIGHT = 2
/** Weight of a nice-to-have in a home's score. */
export const PREFERENCE_WEIGHT = 1

/** Result of a check: true or false, or null when the listing lacks the value (unknown). */
export type CheckResult = boolean | null

export interface HardCriterion {
  id: HardCriterionId
  /** Plain-English label, e.g. "3+ bedrooms". */
  label: string
  /** Where the filter first ran. It is re-checked locally either way. */
  ranAt: FilterStage
  /**
   * What happens to a listing that lacks the value. `remove` for the filters RentCast could apply
   * itself (it drops such listings, so this keeps results the same now that they run here);
   * `keep` (reported as unknown) for location and HOA, where a missing value is no evidence.
   */
  missing: 'keep' | 'remove'
  check: (listing: Listing) => CheckResult
  /**
   * True for a listing this filter does not apply to (lot size for a condo): it is kept, never
   * checked, and reported as not applicable rather than as passing or unknown.
   */
  notApplicable?: (listing: Listing) => boolean
}

/**
 * Property types where lot size means nothing for the home itself (a unit in a building). The
 * listings data gives them no lot size, so a lot filter would otherwise remove every one of them.
 */
export const LOT_SIZE_NOT_APPLICABLE: readonly PropertyType[] = ['Condo', 'Apartment']

/** Whether lot size does not apply to this listing's property type. */
export function lotSizeNotApplicable(listing: Listing): boolean {
  return LOT_SIZE_NOT_APPLICABLE.some(t => sameText(t, listing.propertyType))
}

/** One home's value for a scored criterion. `met` is null when the value is unknown. */
export interface Measurement {
  value: number | boolean | string | null
  met: CheckResult
}

export interface SoftCriterion {
  /** `near:<kind>`, `quiet_street`, `nice:<field>`, `nice:near:<kind>` or `nice:quiet_street`. */
  id: string
  label: string
  /** True for nice-to-haves, false for stated requirements that are scored. */
  preference: boolean
  source: ScoreSource
  /** Weight in the home's score. */
  weight: number
  /** Set for enrichment criteria: which enrichment they depend on. */
  enrichmentKey?: EnrichmentKey
  measure: (listing: Listing, enrichment: HomeEnrichment | undefined) => Measurement
}

export interface CriteriaPlan {
  hard: HardCriterion[]
  soft: SoftCriterion[]
  unverified: UnverifiedCriterion[]
  /**
   * Set when the user named towns (`ClassifyOptions.namedTowns`): for a home whose listing gives
   * another city, that city and the nearest named town; null for a home listed in a named town or
   * with no city. Ranks and labels homes; never removes one.
   */
  townTag?: (listing: Listing) => OutsideNamedTowns | null
}

export interface ClassifyOptions {
  /** Hard filters sent to RentCast. Defaults to `SENT_TO_SOURCE` (location and price). */
  remoteCriteria?: ReadonlySet<HardCriterionId>
  /** Resolved search circles (src/places). When given, location means "inside one of these". */
  areas?: readonly SearchArea[]
  /**
   * Enrichment for this search. When missing, or when it reports a failure for a key, the
   * criteria needing that key are reported as unverified instead of scored.
   */
  enrichment?: EnrichmentData
  /**
   * A specific unverified reason for a free-text criterion, or undefined for the generic
   * `FREE_TEXT_REASON`. The search service uses it for crime and safety wording.
   */
  freeTextReason?: (text: string) => string | undefined
  /**
   * The towns the user named, when every location is a town covered by a circle. Adds the
   * `listing_state` filter (homes listed in a state none of the towns is in are removed; homes with
   * no state are kept) and the plan's `townTag`.
   */
  namedTowns?: readonly NamedTown[]
}

/** Reason given for free-text criteria. */
export const FREE_TEXT_REASON
  = 'The listing data has no field for this (no photos, descriptions or features such as a pool or basement). Check the listing itself.'
/** Reason given when enrichment was not run or returned nothing for the whole search. */
export const ENRICHMENT_UNAVAILABLE_REASON = 'Map data was not available for this search, so this could not be measured.'

/** What enrichment a search needs: the place kinds to look up and whether to check street quiet. */
export function enrichmentNeeds(criteria: NormalizedCriteria): { placeKinds: PlaceKind[], quietStreet: boolean } {
  const kinds = [...(criteria.near ?? []), ...(criteria.nice_to_have?.near ?? [])].map(n => n.kind)
  return {
    placeKinds: [...new Set(kinds)],
    quietStreet: criteria.quiet_street === true || criteria.nice_to_have?.quiet_street === true
  }
}

/** The price ceiling to send to the source: `price_stretch_max` when set, else `price.max`. */
export function effectivePriceRange(criteria: Pick<NormalizedCriteria, 'price' | 'price_stretch_max'>): NumericRange | undefined {
  if (!criteria.price) return undefined
  return { min: criteria.price.min, max: criteria.price_stretch_max ?? criteria.price.max }
}

/** True when the home's price is above `price.max` but within `price_stretch_max`. */
export function isStretchPrice(listing: Listing, criteria: Pick<NormalizedCriteria, 'price' | 'price_stretch_max'>): boolean {
  const max = criteria.price?.max
  const stretch = criteria.price_stretch_max
  const price = listing.price
  if (max === undefined || stretch === undefined || price === null || price === undefined) return false
  return price > max && price <= stretch
}

/** Checks a value against an inclusive range; null when the value is missing. */
export function inRange(value: number | null | undefined, range: NumericRange): CheckResult {
  if (value === null || value === undefined || Number.isNaN(value)) return null
  if (range.min !== undefined && value < range.min) return false
  if (range.max !== undefined && value > range.max) return false
  return true
}

/** The listing field behind each range criterion. */
export const RANGE_FIELDS: Record<RangeField, (l: Listing) => number | null | undefined> = {
  price: l => l.price,
  bedrooms: l => l.bedrooms,
  bathrooms: l => l.bathrooms,
  square_feet: l => l.squareFootage,
  lot_size: l => l.lotSize,
  year_built: l => l.yearBuilt,
  days_on_market: l => l.daysOnMarket
}

const RANGE_ORDER: RangeField[] = ['price', 'bedrooms', 'bathrooms', 'square_feet', 'lot_size', 'year_built', 'days_on_market']

function sameText(a: string | null | undefined, b: string | null | undefined): boolean {
  return a !== null && a !== undefined && b !== null && b !== undefined && a.trim().toLowerCase() === b.trim().toLowerCase()
}

/**
 * Label for one location as the filter checks it, e.g. "Austin, TX", "ZIP 78704", "within 5 mi of
 * 30.27, -97.74". A ZIP is always labelled as the ZIP alone: a radius around it is not supported.
 */
export function locationLabel(loc: Location): string {
  const around = (what: string) => (loc.radius_miles !== undefined ? `within ${formatMiles(loc.radius_miles)} of ${what}` : what)
  if (loc.city !== undefined) return around(loc.county !== undefined ? `${loc.city}, ${loc.county}, ${loc.state}` : `${loc.city}, ${loc.state}`)
  if (loc.zip_code !== undefined) return `ZIP ${loc.zip_code}`
  return around(`${loc.latitude?.toFixed(4)}, ${loc.longitude?.toFixed(4)}`)
}

/** Thrown when a location needs resolving to coordinates (a city with a radius) and no `areas` were given. */
export class UnresolvedLocationError extends Error {
  constructor(public readonly location: Location) {
    super(`The location "${locationLabel(location)}" needs resolving to coordinates first: pass the resolved areas (src/places). `
      + 'Without them the location filter could not remove any home.')
    this.name = 'UnresolvedLocationError'
  }
}

/** True when a location can only be checked against resolved areas (a city with a radius). */
export function needsResolving(loc: Location): boolean {
  return loc.city !== undefined && loc.radius_miles !== undefined
}

function zipMatch(l: Listing, zip: string): CheckResult {
  return l.zipCode ? l.zipCode.slice(0, 5) === zip : null
}

/**
 * Location check. With resolved areas: inside any area, or in any ZIP location (a ZIP has no
 * circle). Otherwise, per location: inside the radius for a point, the same ZIP for a ZIP (a radius
 * around a ZIP is not supported, so only the ZIP itself counts, as the planner tells the user), the
 * same city and state for a city. A city with a radius cannot be checked without areas: that throws
 * `UnresolvedLocationError` instead of keeping every home. Unknown when coordinates or address
 * fields are missing.
 */
function locationCheck(locations: readonly Location[], areas: readonly SearchArea[] | undefined): (l: Listing) => CheckResult {
  const inside = (l: Listing, lat: number, lng: number, radius: number): CheckResult => {
    if (l.latitude === null || l.latitude === undefined || l.longitude === null || l.longitude === undefined) return null
    return milesBetween(l.latitude, l.longitude, lat, lng) <= radius
  }
  if (areas && areas.length > 0) {
    const zips = locations.flatMap(loc => (loc.zip_code !== undefined ? [loc.zip_code] : []))
    return l => anyOf([
      ...areas.map(a => inside(l, a.latitude, a.longitude, a.radius_miles)),
      ...zips.map(z => zipMatch(l, z))
    ])
  }
  const unresolved = locations.find(needsResolving)
  if (unresolved) throw new UnresolvedLocationError(unresolved)
  return l => anyOf(locations.map((loc): CheckResult => {
    if (loc.latitude !== undefined && loc.longitude !== undefined && loc.radius_miles !== undefined) {
      return inside(l, loc.latitude, loc.longitude, loc.radius_miles)
    }
    if (loc.zip_code !== undefined) return zipMatch(l, loc.zip_code)
    if (!l.city || !l.state) return null
    return sameText(l.city, loc.city) && sameText(l.state, loc.state)
  }))
}

/**
 * The location filter's label, e.g. "in Austin, TX" or "within 2 mi of ZIP 98103". "in" goes only
 * before places, never before a "within ..." radius phrase.
 */
export function locationFilterLabel(labels: readonly string[]): string {
  const radius = (t: string) => /^within\b/i.test(t)
  if (!labels.some(radius)) return `in ${joinOr(labels)}`
  return joinOr(labels.map(t => (radius(t) ? t : `in ${t}`)))
}

/** True if any is true; otherwise null if any is unknown; otherwise false. */
function anyOf(results: CheckResult[]): CheckResult {
  if (results.includes(true)) return true
  if (results.includes(null)) return null
  return false
}

function priceLabel(criteria: NormalizedCriteria): string {
  const price = criteria.price as NumericRange
  const base = rangeLabel('price', price, criteria.listing_type)
  return criteria.price_stretch_max !== undefined ? `${base} (stretch to ${formatMoney(criteria.price_stretch_max)})` : base
}

function hardCriteria(criteria: NormalizedCriteria, options: ClassifyOptions): HardCriterion[] {
  const remote = options.remoteCriteria ?? SENT_TO_SOURCE
  const stage = (id: HardCriterionId): FilterStage => (remote.has(id) && REMOTE_CAPABLE_CRITERIA.has(id) ? 'rentcast' : 'local')
  const out: HardCriterion[] = []
  const areas = options.areas && options.areas.length > 0 ? options.areas : undefined
  const locationLabels = areas
    ? [...areas.map(a => a.label ?? locationLabel(a)), ...criteria.locations.filter(l => l.zip_code !== undefined).map(locationLabel)]
    : criteria.locations.map(locationLabel)
  out.push({
    id: 'location',
    label: locationFilterLabel(locationLabels),
    ranAt: stage('location'),
    missing: 'keep',
    check: locationCheck(criteria.locations, options.areas)
  })
  const towns = options.namedTowns ?? []
  if (towns.length > 0) {
    const states = [...new Set(towns.map(t => t.state.toUpperCase()))]
    out.push({
      id: 'listing_state',
      label: `listed in ${joinOr(states)}`,
      ranAt: 'local',
      missing: 'keep',
      check: l => (l.state && l.state.trim() ? states.includes(l.state.trim().toUpperCase()) : null)
    })
  }
  if (criteria.property_types) {
    const types = criteria.property_types
    out.push({
      id: 'property_types',
      label: `property type ${joinOr(types)}`,
      ranAt: stage('property_types'),
      missing: 'remove',
      check: l => (l.propertyType ? types.some(t => sameText(t, l.propertyType)) : null)
    })
  }
  for (const field of RANGE_ORDER) {
    const range = criteria[field]
    if (!range) continue
    const effective = field === 'price' ? (effectivePriceRange(criteria) as NumericRange) : range
    let label = field === 'price' ? priceLabel(criteria) : rangeLabel(field, range, criteria.listing_type)
    // Lot size does not apply to condos and apartments: they are kept, and the label says so
    // (unless the property-type filter already leaves none of them).
    const lotNotApplicable = field === 'lot_size'
      && (!criteria.property_types || criteria.property_types.some(t => LOT_SIZE_NOT_APPLICABLE.includes(t)))
    if (lotNotApplicable) label += ' (not applicable to condos and apartments, which are kept)'
    out.push({
      id: field,
      label,
      ranAt: stage(field),
      missing: 'remove',
      check: l => inRange(RANGE_FIELDS[field](l), effective),
      ...(lotNotApplicable ? { notApplicable: lotSizeNotApplicable } : {})
    })
  }
  if (criteria.max_hoa !== undefined) {
    const max = criteria.max_hoa
    out.push({
      id: 'max_hoa',
      label: `HOA up to ${formatMoney(max)} a month`,
      ranAt: 'local',
      missing: 'keep',
      check: l => inRange(l.hoa?.fee, { max })
    })
  }
  // Keep the fixed funnel order whatever order the fields were built in.
  return out.sort((a, b) => HARD_CRITERIA.indexOf(a.id) - HARD_CRITERIA.indexOf(b.id))
}

function nearCriterion(near: Near, preference: boolean): SoftCriterion {
  return {
    id: `${preference ? 'nice:' : ''}near:${near.kind}`,
    label: `within ${formatMiles(near.max_miles)} of ${placeName(near.kind)}`,
    preference,
    source: 'enrichment',
    weight: preference ? PREFERENCE_WEIGHT : REQUIREMENT_WEIGHT,
    enrichmentKey: near.kind,
    measure: (_l, e) => {
      const nearest = e?.nearest
      if (!nearest || !(near.kind in nearest)) return { value: null, met: null }
      const found = nearest[near.kind]
      if (found === null || found === undefined) return { value: null, met: false }
      return { value: Math.round(found.miles * 100) / 100, met: found.miles <= near.max_miles }
    }
  }
}

function quietCriterion(preference: boolean): SoftCriterion {
  return {
    id: `${preference ? 'nice:' : ''}quiet_street`,
    label: 'quiet street',
    preference,
    source: 'enrichment',
    weight: preference ? PREFERENCE_WEIGHT : REQUIREMENT_WEIGHT,
    enrichmentKey: 'quiet_street',
    measure: (_l, e) => {
      const q = e?.quietStreet
      if (!q) return { value: null, met: null }
      return { value: q.quiet, met: q.quiet }
    }
  }
}

function niceListingCriteria(nice: NiceToHave, criteria: NormalizedCriteria): SoftCriterion[] {
  const out: SoftCriterion[] = []
  if (nice.property_types) {
    const types = nice.property_types
    out.push({
      id: 'nice:property_types',
      label: `property type ${joinOr(types)}`,
      preference: true,
      source: 'listing',
      weight: PREFERENCE_WEIGHT,
      measure: l => ({ value: l.propertyType ?? null, met: l.propertyType ? types.some(t => sameText(t, l.propertyType)) : null })
    })
  }
  for (const field of RANGE_ORDER) {
    const range = nice[field]
    if (!range) continue
    out.push({
      id: `nice:${field}`,
      label: rangeLabel(field, range, criteria.listing_type),
      preference: true,
      source: 'listing',
      weight: PREFERENCE_WEIGHT,
      measure: (l) => {
        const value = RANGE_FIELDS[field](l)
        return { value: value ?? null, met: inRange(value, range) }
      }
    })
  }
  if (nice.max_hoa !== undefined) {
    const max = nice.max_hoa
    out.push({
      id: 'nice:max_hoa',
      label: `HOA up to ${formatMoney(max)} a month`,
      preference: true,
      source: 'listing',
      weight: PREFERENCE_WEIGHT,
      measure: l => ({ value: l.hoa?.fee ?? null, met: inRange(l.hoa?.fee, { max }) })
    })
  }
  return out
}

/** Why an enrichment key cannot be scored for this search, or undefined when it can. */
function enrichmentProblem(key: EnrichmentKey, enrichment: EnrichmentData | undefined): string | undefined {
  if (!enrichment) return ENRICHMENT_UNAVAILABLE_REASON
  const failure = enrichment.failures?.[key]
  return failure === undefined ? undefined : `Could not be measured: ${failure}`
}

/** A city name for comparison: lowercase, no accents or punctuation, "St" as "saint" (as the town list spells it). */
export function cityKey(name: string): string {
  const expand: Record<string, string> = { st: 'saint', ste: 'sainte', mt: 'mount', ft: 'fort', pt: 'point' }
  return name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/['’`.]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean).map(w => expand[w] ?? w).join(' ')
}

/** Type words a town's name may end with; the listing may give the name without it ("Boise City" is listed as "Boise"). */
const TOWN_TYPE_WORDS = /\s+(?:city|town|township|village|borough|charter township)$/

/** Every key a listing's city may match for this town: its name and aliases, each also without a trailing type word. */
function townKeys(town: NamedTown): Set<string> {
  const keys = new Set<string>()
  for (const name of [town.name, ...(town.aliases ?? [])]) {
    const key = cityKey(name)
    if (!key) continue
    keys.add(key)
    const base = key.replace(TOWN_TYPE_WORDS, '')
    if (base) keys.add(base)
  }
  return keys
}

/**
 * The town tag for a search over named towns. A home is in a named town when its listing's city
 * is that town's name or alias (case and punctuation ignored) and its state matches (or is
 * missing); a home with no city is not tagged. Any other home gets its listed city, the nearest
 * named town and the distance to that town's centre (null without coordinates). Listing cities
 * are postal names, so the tag states what the listing says, not where the town line runs.
 */
export function townTagger(towns: readonly NamedTown[]): (listing: Listing) => OutsideNamedTowns | null {
  const keyed = towns.map(t => ({ town: t, keys: townKeys(t), state: t.state.toUpperCase() }))
  return (l) => {
    const city = l.city?.trim()
    if (!city) return null
    const key = cityKey(city)
    const state = l.state?.trim().toUpperCase()
    if (keyed.some(t => t.keys.has(key) && (!state || state === t.state))) return null
    let nearest: { name: string, miles: number } | undefined
    if (typeof l.latitude === 'number' && typeof l.longitude === 'number') {
      for (const t of towns) {
        const miles = milesBetween(l.latitude, l.longitude, t.latitude, t.longitude)
        if (!nearest || miles < nearest.miles) nearest = { name: t.name, miles }
      }
    }
    const only = new Set(towns.map(t => t.name)).size === 1 ? towns[0]?.name ?? null : null
    return {
      listed_city: city,
      nearest_town: nearest?.name ?? only,
      miles: nearest ? Math.round(nearest.miles * 10) / 10 : null
    }
  }
}

/**
 * Splits a normalized search into hard filters (in the fixed funnel order), scored criteria
 * (requirements first, then nice-to-haves) and unverified criteria.
 */
export function classifyCriteria(criteria: NormalizedCriteria, options: ClassifyOptions = {}): CriteriaPlan {
  const hard = hardCriteria(criteria, options)
  const candidates: SoftCriterion[] = [
    ...(criteria.near ?? []).map(n => nearCriterion(n, false)),
    ...(criteria.quiet_street ? [quietCriterion(false)] : [])
  ]
  const nice = criteria.nice_to_have
  if (nice) {
    candidates.push(...niceListingCriteria(nice, criteria))
    candidates.push(...(nice.near ?? []).map(n => nearCriterion(n, true)))
    if (nice.quiet_street) candidates.push(quietCriterion(true))
  }

  const soft: SoftCriterion[] = []
  const unverified: UnverifiedCriterion[] = []
  for (const c of candidates) {
    const problem = c.enrichmentKey ? enrichmentProblem(c.enrichmentKey, options.enrichment) : undefined
    if (problem) unverified.push({ id: c.id, label: c.label, preference: c.preference, reason: problem })
    else soft.push(c)
  }
  const reason = (text: string) => options.freeTextReason?.(text) ?? FREE_TEXT_REASON
  ;(criteria.other_criteria ?? []).forEach((text, i) => {
    unverified.push({ id: `other:${i + 1}`, label: text, preference: false, reason: reason(text) })
  })
  ;(nice?.other_criteria ?? []).forEach((text, i) => {
    unverified.push({ id: `nice:other:${i + 1}`, label: text, preference: true, reason: reason(text) })
  })
  const towns = options.namedTowns ?? []
  return { hard, soft, unverified, ...(towns.length > 0 ? { townTag: townTagger(towns) } : {}) }
}
