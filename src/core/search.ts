// The search pipeline after listings are fetched: hard filters with a count after each, scoring,
// ranking, the criteria report, the funnel and the applied-filters echo. Pure: the same inputs
// always give the same output, and nothing is kept between calls.
import {
  classifyCriteria,
  isStretchPrice,
  type CriteriaPlan,
  type HardCriterion,
  type HardCriterionId,
  type Measurement,
  type SoftCriterion
} from './criteria.js'
import { formatMiles, formatMoney, formatNumber, joinOr } from './format.js'
import type { EnrichmentData, HomeEnrichment, Listing, NamedTown, SearchArea, SourceInfo } from './listing.js'
import { normalizeCriteria, type NormalizedCriteria } from './normalize.js'
import type {
  AppliedFilters,
  CriteriaReport,
  Funnel,
  FunnelHardStep,
  FunnelSoftCount,
  HomeDistance,
  HomeResult,
  OutsideNamedTowns,
  SearchHomesOutput
} from './output.js'
import type { SearchCriteria, SearchHomesInput, SortOrder } from './schema.js'
import { isSteeredByProtectedCharacteristic } from './steering.js'

/** A home that passed every hard filter, with its scored measurements. */
export interface ScoredHome {
  listing: Listing
  /** Weighted share of scored criteria met, 0 to 1 (1 when nothing is scored). */
  score: number
  stretch: boolean
  /** Measurement per soft criterion id. */
  measurements: Map<string, Measurement>
  matched: string[]
  missed: string[]
  /** Hard and soft criterion ids whose value is missing for this home. */
  unknown: string[]
  /** Set when the user named towns and the listing gives another city (`CriteriaPlan.townTag`). */
  outside: OutsideNamedTowns | null
}

/** Drops repeated listings (same id), keeping the first. Several requests may overlap. */
export function dedupeListings(listings: readonly Listing[]): Listing[] {
  const seen = new Set<string>()
  return listings.filter((l) => {
    if (seen.has(l.id)) return false
    seen.add(l.id)
    return true
  })
}

export interface HardFilterResult {
  kept: Listing[]
  steps: FunnelHardStep[]
  /** Per listing id, the hard criteria it passed only because the value was missing. */
  unknownByHome: Map<string, HardCriterionId[]>
  /** Per listing id, the hard criteria that do not apply to it (kept without a check). */
  notApplicableByHome: Map<string, HardCriterionId[]>
}

/**
 * Applies hard filters one at a time, in the order given, recording how many homes remain after
 * each. A listing missing the value a filter needs is removed (counted in `missing_removed`) when
 * the filter says so (`missing: 'remove'`, as RentCast does), else kept and counted as `unknown_kept`.
 * A listing the filter does not apply to (`notApplicable`) is kept unchecked and counted as
 * `not_applicable_kept`.
 */
export function applyHardFilters(listings: readonly Listing[], hard: readonly HardCriterion[]): HardFilterResult {
  let remaining = [...listings]
  const steps: FunnelHardStep[] = []
  const unknownByHome = new Map<string, HardCriterionId[]>()
  const notApplicableByHome = new Map<string, HardCriterionId[]>()
  for (const criterion of hard) {
    const next: Listing[] = []
    let unknownKept = 0
    let missingRemoved = 0
    let notApplicableKept = 0
    for (const listing of remaining) {
      if (criterion.notApplicable?.(listing)) {
        notApplicableKept++
        notApplicableByHome.set(listing.id, [...(notApplicableByHome.get(listing.id) ?? []), criterion.id])
        next.push(listing)
        continue
      }
      const result = criterion.check(listing)
      if (result === false) continue
      if (result === null && criterion.missing === 'remove') {
        missingRemoved++
        continue
      }
      if (result === null) {
        unknownKept++
        unknownByHome.set(listing.id, [...(unknownByHome.get(listing.id) ?? []), criterion.id])
      }
      next.push(listing)
    }
    steps.push({
      id: criterion.id,
      label: criterion.label,
      ran_at: criterion.ranAt,
      remaining: next.length,
      removed: remaining.length - next.length,
      unknown_kept: unknownKept,
      missing_removed: missingRemoved,
      not_applicable_kept: notApplicableKept
    })
    remaining = next
  }
  return { kept: remaining, steps, unknownByHome, notApplicableByHome }
}

/** Measures every soft criterion for every home and computes its weighted score. Removes nothing. */
export function scoreHomes(
  listings: readonly Listing[],
  plan: Pick<CriteriaPlan, 'soft' | 'townTag'>,
  criteria: Pick<NormalizedCriteria, 'price' | 'price_stretch_max'>,
  enrichment?: EnrichmentData,
  unknownByHome: ReadonlyMap<string, readonly string[]> = new Map()
): ScoredHome[] {
  return listings.map((listing) => {
    const homeEnrichment: HomeEnrichment | undefined = enrichment?.homes.get(listing.id)
    const measurements = new Map<string, Measurement>()
    const matched: string[] = []
    const missed: string[] = []
    const unknown: string[] = [...(unknownByHome.get(listing.id) ?? [])]
    let totalWeight = 0
    let metWeight = 0
    for (const c of plan.soft) {
      const m = c.measure(listing, homeEnrichment)
      measurements.set(c.id, m)
      totalWeight += c.weight
      if (m.met === true) {
        metWeight += c.weight
        matched.push(c.id)
      } else if (m.met === false) {
        missed.push(c.id)
      } else {
        unknown.push(c.id)
      }
    }
    const score = totalWeight === 0 ? 1 : Math.round((metWeight / totalWeight) * 1000) / 1000
    const outside = plan.townTag?.(listing) ?? null
    return { listing, score, stretch: isStretchPrice(listing, criteria), measurements, matched, missed, unknown, outside }
  })
}

type Key = number | string | null | undefined

/** Compares with nulls last; `dir` 1 ascending, -1 descending. */
function cmp(a: Key, b: Key, dir: 1 | -1 = 1): number {
  const aMissing = a === null || a === undefined
  const bMissing = b === null || b === undefined
  if (aMissing || bMissing) return aMissing === bMissing ? 0 : aMissing ? 1 : -1
  if (a < b) return -dir
  if (a > b) return dir
  return 0
}

/**
 * Orders homes. `best_match`: in-budget before stretch (a stretch home never outranks an in-budget
 * one), then score, then homes listed in a named town before those listed in a nearby city, then
 * cheaper first.
 * `price_asc`/`price_desc`: price. `newest`: fewest days on market. `largest`: square feet.
 * Ties fall back to listed in a named town first, then score, then listing id, so the order is
 * stable across runs.
 */
export function rankHomes(homes: readonly ScoredHome[], sort: SortOrder): ScoredHome[] {
  const outside = (h: ScoredHome) => Number(h.outside !== null)
  const primary: Record<SortOrder, (a: ScoredHome, b: ScoredHome) => number> = {
    best_match: (a, b) => cmp(Number(a.stretch), Number(b.stretch)) || cmp(a.score, b.score, -1) || cmp(outside(a), outside(b)) || cmp(a.listing.price, b.listing.price),
    price_asc: (a, b) => cmp(a.listing.price, b.listing.price),
    price_desc: (a, b) => cmp(a.listing.price, b.listing.price, -1),
    newest: (a, b) => cmp(a.listing.daysOnMarket, b.listing.daysOnMarket),
    largest: (a, b) => cmp(a.listing.squareFootage, b.listing.squareFootage, -1)
  }
  return [...homes].sort((a, b) => primary[sort](a, b) || cmp(outside(a), outside(b)) || cmp(a.score, b.score, -1) || cmp(a.listing.id, b.listing.id))
}

/** Of the given homes, how many meet, miss or have unknown values for each soft criterion. */
export function countSoftCriteria(homes: readonly ScoredHome[], soft: readonly SoftCriterion[]): FunnelSoftCount[] {
  return soft.map((c) => {
    let met = 0
    let notMet = 0
    let unknown = 0
    for (const h of homes) {
      const m = h.measurements.get(c.id)?.met
      if (m === true) met++
      else if (m === false) notMet++
      else unknown++
    }
    return { id: c.id, label: c.label, preference: c.preference, met, not_met: notMet, unknown }
  })
}

/** The criteria report: applied hard filters, scored criteria with values for the returned homes, and unverified ones. */
export function buildCriteriaReport(plan: CriteriaPlan, returned: readonly ScoredHome[]): CriteriaReport {
  return {
    applied: plan.hard.map(h => ({ id: h.id, label: h.label, ran_at: h.ranAt })),
    scored: plan.soft.map(c => ({
      id: c.id,
      label: c.label,
      preference: c.preference,
      source: c.source,
      measured: returned.map((h) => {
        const m = h.measurements.get(c.id) ?? { value: null, met: null }
        return { home_id: h.listing.id, value: m.value, met: m.met }
      })
    })),
    unverified: plan.unverified.map(u => ({ ...u }))
  }
}

/** Instruction to the model that travels with `applied_filters`. */
export const APPLIED_FILTERS_INSTRUCTION
  = 'These lines are the complete set of criteria this search used. When describing the results, mention only these '
    + 'criteria and do not say any other filter was applied. Scored and nice-to-have criteria only ranked homes; '
    + 'they removed none. If the user changes, adds or drops anything, call search_homes again with the full set of criteria.'

/** One line per criterion, exactly as used, plus the instruction to cite only these. */
export function buildAppliedFilters(criteria: NormalizedCriteria, plan: CriteriaPlan): AppliedFilters {
  const lines: string[] = [`Listing type: ${criteria.listing_type === 'sale' ? 'for sale' : 'for rent'}`]
  for (const h of plan.hard) lines.push(`Filter (${h.ranAt === 'rentcast' ? 'by the listings source' : 'by this server'}): ${h.label}`)
  for (const c of plan.soft) lines.push(`${c.preference ? 'Nice to have, scored' : 'Scored, not filtered'}: ${c.label}`)
  for (const u of plan.unverified) lines.push(`${u.preference ? 'Nice to have, not verified' : 'Not verified'}: ${u.label}`)
  lines.push(`Sort: ${criteria.sort.replace('_', ' ')}; up to ${criteria.limit} homes`)
  return { lines, instruction: APPLIED_FILTERS_INSTRUCTION }
}

function placeWord(id: string): string {
  return id.replace(/^nice:/, '').replace(/^near:/, '').replace('_', ' ')
}

/** Short phrase for a met or missed soft criterion, with the measured value where it helps. */
function softPhrase(c: SoftCriterion, m: Measurement): string {
  if (c.enrichmentKey && c.enrichmentKey !== 'quiet_street') {
    const what = placeWord(c.id)
    if (typeof m.value === 'number') return `${what} ${formatMiles(m.value)}`
    return `no ${what} nearby`
  }
  return c.label
}

/** One line explaining a home: its key facts, what it meets and misses, and the stretch label. */
export function whyLine(home: ScoredHome, plan: Pick<CriteriaPlan, 'soft'>, listingType: NormalizedCriteria['listing_type']): string {
  const l = home.listing
  const facts: string[] = []
  if (l.price !== null && l.price !== undefined) facts.push(listingType === 'rent' ? `${formatMoney(l.price)}/mo` : formatMoney(l.price))
  if (l.bedrooms !== null && l.bedrooms !== undefined) facts.push(`${l.bedrooms} bd`)
  if (l.bathrooms !== null && l.bathrooms !== undefined) facts.push(`${l.bathrooms} ba`)
  if (l.squareFootage !== null && l.squareFootage !== undefined) facts.push(`${formatNumber(l.squareFootage)} sq ft`)
  if (l.yearBuilt !== null && l.yearBuilt !== undefined) facts.push(`built ${l.yearBuilt}`)
  const parts = [facts.length > 0 ? `${facts.join(', ')}.` : 'Passes every filter.']
  const phrases = (ids: readonly string[]) =>
    plan.soft.filter(c => ids.includes(c.id)).map(c => softPhrase(c, home.measurements.get(c.id) ?? { value: null, met: null }))
  const meets = phrases(home.matched)
  const misses = phrases(home.missed)
  if (meets.length > 0) parts.push(`Meets: ${meets.join(', ')}.`)
  if (misses.length > 0) parts.push(`Misses: ${misses.join(', ')}.`)
  if (home.stretch) parts.push('Above the normal budget, within the stretch price.')
  return parts.join(' ')
}

function homeResult(
  home: ScoredHome,
  criteria: NormalizedCriteria,
  plan: CriteriaPlan,
  enrichment: EnrichmentData | undefined,
  notApplicable: readonly string[]
): HomeResult {
  const l = home.listing
  const nearItems = [
    ...(criteria.near ?? []).map(n => ({ near: n, id: `near:${n.kind}` })),
    ...(criteria.nice_to_have?.near ?? []).map(n => ({ near: n, id: `nice:near:${n.kind}` }))
  ]
  const distances: HomeDistance[] = nearItems.map(({ near, id }) => {
    const m = home.measurements.get(id)
    return {
      kind: near.kind,
      miles: typeof m?.value === 'number' ? m.value : null,
      max_miles: near.max_miles,
      met: m?.met ?? null
    }
  })
  const quietScored = plan.soft.some(c => c.enrichmentKey === 'quiet_street')
  const q = quietScored ? enrichment?.homes.get(l.id)?.quietStreet : undefined
  const fallbackAddress = [l.city, l.state].filter(Boolean).join(', ')
  return {
    id: l.id,
    address: l.formattedAddress ?? l.addressLine1 ?? (fallbackAddress || 'Address not listed'),
    city: l.city ?? null,
    state: l.state ?? null,
    zip_code: l.zipCode ?? null,
    latitude: l.latitude ?? null,
    longitude: l.longitude ?? null,
    property_type: l.propertyType ?? null,
    price: l.price ?? null,
    bedrooms: l.bedrooms ?? null,
    bathrooms: l.bathrooms ?? null,
    square_feet: l.squareFootage ?? null,
    lot_size: l.lotSize ?? null,
    year_built: l.yearBuilt ?? null,
    hoa_fee: l.hoa?.fee ?? null,
    days_on_market: l.daysOnMarket ?? null,
    listed_date: l.listedDate ?? null,
    status: l.status ?? null,
    stretch_price: home.stretch,
    score: home.score,
    distances,
    quiet_street: q ? { quiet: q.quiet, road_class: q.roadClass, miles_to_major_road: q.milesToMajorRoad } : null,
    matched: home.matched,
    missed: home.missed,
    unknown: home.unknown,
    not_applicable: [...notApplicable],
    why: whyLine(home, plan, criteria.listing_type),
    ...(home.outside ? { outside_named_towns: { ...home.outside } } : {})
  }
}

export interface RunSearchInput {
  /** The search as the model sent it, or already normalized. Validated again here. */
  criteria: SearchHomesInput | SearchCriteria | NormalizedCriteria
  /** Every listing fetched for this search (all requests together). Duplicates are dropped. */
  listings: readonly Listing[]
  /** Resolved search circles from src/places. See `ClassifyOptions.areas`. */
  areas?: readonly SearchArea[]
  /** Enrichment from src/enrich. Leave out when it was not run; enrichment criteria are then unverified. */
  enrichment?: EnrichmentData
  /** Facts about the fetch. Defaults: not cached, not capped, date unknown, cap not reached. */
  source?: Partial<SourceInfo>
  /** Hard filters that were sent to RentCast. Defaults to location and price (`SENT_TO_SOURCE`). */
  remoteCriteria?: ReadonlySet<HardCriterionId>
  /** See `ClassifyOptions.freeTextReason`. */
  freeTextReason?: (text: string) => string | undefined
  /** See `ClassifyOptions.namedTowns`. */
  namedTowns?: readonly NamedTown[]
}

export interface RunSearchResult {
  /** The tool's `structuredContent`; valid against `SearchHomesOutputSchema`. */
  output: SearchHomesOutput
  /** The listings behind `output.homes`, in the same order (for widget-only data in `_meta`). */
  listings: Listing[]
  /** The normalized criteria and plan used, for logging and the widget. */
  criteria: NormalizedCriteria
  plan: CriteriaPlan
}

/** Names the map data and its age on the report when a distance or street criterion was scored. */
function withMapData(report: CriteriaReport, plan: CriteriaPlan, enrichment: EnrichmentData | undefined): CriteriaReport {
  const description = enrichment?.source?.description
  if (!description || !plan.soft.some(c => c.source === 'enrichment')) return report
  return { ...report, map_data: description }
}

/** Notice added when the source returned no listings at all, so no filter here removed anything. */
export const NO_LISTINGS_NOTICE
  = 'The listings source returned no homes for this area and price range, so no filter here removed any. '
    + 'Suggest a wider area or a different price range.'
/** Reason given for an enrichment criterion that was not measured for any home that passed the filters. */
export const NOT_MEASURED_REASON
  = 'Map data had no measurement for this at any home that passed the filters, so it could not be measured and was left out of the scores.'

/**
 * Thrown by `runSearch` for a search steered by a protected characteristic: one was mentioned, or
 * a free-text criterion asks for one. The search service refuses these before fetching anything;
 * this is the backstop for any other caller.
 */
export class SearchDeclinedError extends Error {
  readonly reason = 'protected_characteristic' as const
  constructor() {
    super('Search declined: it picks or avoids an area or its residents by a protected characteristic.')
    this.name = 'SearchDeclinedError'
  }
}

/**
 * Moves each enrichment criterion that is unknown for every kept home from scored to unverified:
 * enrichment ran but never measured it (for example a capped lookup that recorded no failure), so
 * scoring it would only lower every home's score.
 */
export function dropUnmeasuredEnrichment(plan: CriteriaPlan, homes: readonly ScoredHome[]): CriteriaPlan {
  if (homes.length === 0) return plan
  const unmeasured = plan.soft.filter(c => c.enrichmentKey !== undefined && homes.every(h => (h.measurements.get(c.id)?.met ?? null) === null))
  if (unmeasured.length === 0) return plan
  return {
    ...plan,
    soft: plan.soft.filter(c => !unmeasured.includes(c)),
    unverified: [
      ...unmeasured.map(c => ({ id: c.id, label: c.label, preference: c.preference, reason: NOT_MEASURED_REASON })),
      ...plan.unverified
    ]
  }
}

/** How the homes that matched split between the towns the user named and nearby cities. */
export interface TownSplit {
  /** Town names as the user will read them, e.g. ["Berkeley", "Albany", "El Cerrito"]. */
  towns: readonly string[]
  /** Matches whose listing gives a city other than a named town. */
  outside: number
  /** Matches whose listing gives no city at all. */
  noCity: number
}

export interface MatchSummary {
  /** One plain sentence for the user, shown word for word in the widget. */
  sentence: string
  /** For the model: how to say it. */
  instruction: string
}

export interface MatchSummaryOptions {
  /** Set when the user named towns; the sentence splits the count when any match is listed elsewhere. */
  split?: TownSplit
  /** True when the listings service did not answer for part of the area. */
  partial?: boolean
  /** True when nothing was fetched because the listing-request allowance is used up and nothing was saved. */
  capReachedNothingSaved?: boolean
}

/** The match sentence when the allowance is used up and no saved listings cover the search. */
export const CAP_REACHED_NOTHING_SAVED_SENTENCE
  = 'No homes could be searched: this server has used its listing-request allowance for now and has no saved listings for this search.'
/** Added to the sentence when part of the area could not be searched. */
export const PARTIAL_SENTENCE = 'These results are partial: the listings service did not answer for part of the area.'

/**
 * The match count as one plain sentence (the widget shows it under its heading, word for word),
 * and the instruction for the model on how to say it. The numbers are the ones the widget's
 * heading shows ("Top 4 of 7 homes for sale"): homes that passed every filter, and how many of them
 * are shown. The model reads many counts (listings fetched, each funnel step); this is the one to repeat.
 */
export function matchSummary(
  totalFound: number,
  returned: number,
  listingType: NormalizedCriteria['listing_type'],
  options: MatchSummaryOptions = {}
): MatchSummary {
  const what = listingType === 'rent' ? 'for rent' : 'for sale'
  const n = (x: number) => formatNumber(x)
  const homes = (x: number) => `${n(x)} ${x === 1 ? 'home' : 'homes'}`
  const instruction: string[] = []
  let sentence: string
  if (totalFound === 0 && options.capReachedNothingSaved) {
    sentence = CAP_REACHED_NOTHING_SAVED_SENTENCE
    instruction.push('Say that this server has used its listing allowance for now and has no saved listings for this search, so it could not search; '
      + 'do not say there are no homes here and do not suggest a wider area. Suggest trying again later.')
  } else if (totalFound === 0) {
    sentence = options.partial
      ? `No homes ${what} matched every filter in the part of the area that could be searched.`
      : `No homes ${what} matched every filter.`
    instruction.push('Say that no homes matched every filter; the funnel shows which filter removed the most.')
  } else {
    const split = options.split
    const splitParts = split && split.outside > 0
      ? [
          `${n(totalFound - split.outside - split.noCity)} listed in ${joinOr(split.towns)}`,
          `${n(split.outside)} listed in ${split.outside === 1 ? 'a nearby city' : 'nearby cities'}`,
          ...(split.noCity > 0 ? [`${n(split.noCity)} with no city listed`] : [])
        ]
      : undefined
    if (returned < totalFound) {
      sentence = splitParts
        ? `${homes(totalFound)} ${what} matched every filter: ${splitParts.join(', ')}. The top ${n(returned)} are shown.`
        : `${homes(totalFound)} ${what} matched every filter; the top ${n(returned)} are shown.`
      instruction.push(`Say "${n(totalFound)} matches, showing ${n(returned)}", not the number of listings fetched.`)
    } else {
      sentence = splitParts
        ? `${homes(totalFound)} ${what} matched every filter, all shown: ${splitParts.join(', ')}.`
        : `${homes(totalFound)} ${what} matched every filter, all shown.`
      instruction.push(`Say "${n(totalFound)} ${totalFound === 1 ? 'match' : 'matches'}", not the number of listings fetched.`)
    }
    if (splitParts && split) {
      instruction.push(`Also say that ${n(split.outside)} ${split.outside === 1 ? 'is' : 'are'} listed in a nearby city rather than in a town the user named; `
        + 'those homes carry `outside_named_towns`. Describe each as "listed in <listed_city>": it may still be inside the named town under a postal name.')
    }
  }
  if (options.partial) {
    sentence += ` ${PARTIAL_SENTENCE}`
    instruction.push('Tell the user these results are partial because the listings service did not answer for part of the area.')
  }
  return { sentence, instruction: instruction.join(' ') }
}

/** Notice added when hard filters leave nothing. */
export const EMPTY_RESULT_NOTICE
  = 'No home passed every filter. The funnel shows how many homes each filter removed; suggest loosening the one that removed the most.'
/** Most listings the source returns for one request. There is no paging: each page is billed. */
export const SOURCE_PAGE_LIMIT = 500
/** Notice added when the source returned a full page. */
export const CAPPED_NOTICE
  = `This area has more listings than one request to the listings source returns, so every count here comes from the first ${SOURCE_PAGE_LIMIT} listings only. `
    + 'More matching homes may exist. Narrow the area or the price range to see the rest.'

/**
 * Runs the whole pure part of a search: normalize, classify, filter with a funnel, score, rank,
 * and build the output. Soft criteria never remove a home, so the result is empty only when a
 * hard filter (or the source) left nothing. Throws `SearchDeclinedError` for a search steered by
 * a protected characteristic, and `UnresolvedLocationError` for a city with a radius and no areas.
 */
export function runSearch(input: RunSearchInput): RunSearchResult {
  const criteria = normalizeCriteria(input.criteria)
  if (isSteeredByProtectedCharacteristic(criteria)) throw new SearchDeclinedError()
  const classified = classifyCriteria(criteria, {
    remoteCriteria: input.remoteCriteria,
    areas: input.areas,
    enrichment: input.enrichment,
    freeTextReason: input.freeTextReason,
    ...(input.namedTowns ? { namedTowns: input.namedTowns } : {})
  })
  const fetched = dedupeListings(input.listings)
  const { kept, steps, unknownByHome, notApplicableByHome } = applyHardFilters(fetched, classified.hard)
  const firstScores = scoreHomes(kept, classified, criteria, input.enrichment, unknownByHome)
  const plan = dropUnmeasuredEnrichment(classified, firstScores)
  const scored = plan === classified ? firstScores : scoreHomes(kept, plan, criteria, input.enrichment, unknownByHome)
  const ranked = rankHomes(scored, criteria.sort)
  const returned = ranked.slice(0, criteria.limit)

  const funnel: Funnel = { fetched: fetched.length, hard: steps, soft: countSoftCriteria(scored, plan.soft) }
  const capped = input.source?.capped ?? false
  const notices = [...(input.source?.notices ?? [])]
  if (capped) notices.push(CAPPED_NOTICE)
  // With the allowance used up and nothing saved, an empty fetch says nothing about the market:
  // the allowance notice is the whole story, not "try a wider area".
  const capReachedNothingSaved = fetched.length === 0 && (input.source?.spendCapReached ?? false)
  if (fetched.length === 0) {
    if (!capReachedNothingSaved) notices.push(NO_LISTINGS_NOTICE)
  } else if (kept.length === 0) {
    notices.push(EMPTY_RESULT_NOTICE)
  }

  const towns = input.namedTowns ?? []
  const split: TownSplit | undefined = towns.length > 0
    ? {
        towns: [...new Set(towns.map(t => t.name))],
        outside: scored.filter(h => h.outside !== null).length,
        noCity: scored.filter(h => !h.listing.city?.trim()).length
      }
    : undefined
  const summary = matchSummary(kept.length, returned.length, criteria.listing_type, {
    ...(split ? { split } : {}),
    partial: input.source?.partial ?? false,
    capReachedNothingSaved
  })

  const output: SearchHomesOutput = {
    homes: returned.map(h => homeResult(h, criteria, plan, input.enrichment, notApplicableByHome.get(h.listing.id) ?? [])),
    criteria_report: withMapData(buildCriteriaReport(plan, returned), plan, input.enrichment),
    funnel,
    applied_filters: buildAppliedFilters(criteria, plan),
    summary: summary.sentence,
    summary_instruction: summary.instruction,
    total_found: kept.length,
    returned: returned.length,
    capped,
    from_cache: input.source?.fromCache ?? false,
    data_as_of: input.source?.dataAsOf ?? null,
    spend_cap_reached: input.source?.spendCapReached ?? false,
    notices
  }
  return { output, listings: returned.map(h => h.listing), criteria, plan }
}
