// Output contract for the `search_homes` tool (its `structuredContent`). The model reads all of
// it, so it stays lean: facts, distances and match reasons per home. Image URLs and other
// widget-only data belong in the tool result's `_meta`, not here.
import { z } from 'zod'
import { PlaceKindSchema } from './schema.js'

/** Where a hard filter first ran. Every hard filter is also re-checked locally for an exact funnel. */
export const FILTER_STAGES = ['rentcast', 'local'] as const
export const FilterStageSchema = z.enum(FILTER_STAGES)
export type FilterStage = (typeof FILTER_STAGES)[number]

/** Where a scored criterion's value comes from. */
export const SCORE_SOURCES = ['listing', 'enrichment'] as const
export const ScoreSourceSchema = z.enum(SCORE_SOURCES)
export type ScoreSource = (typeof SCORE_SOURCES)[number]

/**
 * Criterion ids are stable strings the widget and evals key on:
 * - hard filters: `location`, `listing_state`, `property_types`, `price`, `bedrooms`, `bathrooms`, `square_feet`,
 *   `lot_size`, `year_built`, `days_on_market`, `max_hoa`
 * - scored requirements: `near:<kind>`, `quiet_street`
 * - preferences: `nice:<field>`, `nice:near:<kind>`, `nice:quiet_street`, `nice:other:<n>`
 * - free text: `other:<n>` (n counts from 1)
 */
export const CriterionIdSchema = z.string().min(1)

const measuredValue = z.union([z.number(), z.boolean(), z.string(), z.null()])

export const HomeDistanceSchema = z.object({
  kind: PlaceKindSchema,
  miles: z.number().nullable().describe('Distance to the nearest one, or null when none was found or it was not measured.'),
  max_miles: z.number().describe('The distance the user asked for.'),
  met: z.boolean().nullable().describe('null when unknown.')
})
export type HomeDistance = z.output<typeof HomeDistanceSchema>

export const HomeQuietStreetSchema = z.object({
  quiet: z.boolean(),
  road_class: z.string().nullable(),
  miles_to_major_road: z.number().nullable()
})

export const OutsideNamedTownsSchema = z.object({
  listed_city: z.string().describe('The city the listing gives in its address.'),
  nearest_town: z.string().nullable().describe('The nearest town the user named, or null when the home has no coordinates and several towns were named.'),
  miles: z.number().nullable().describe('Straight-line miles from that town\'s centre, or null when the home has no coordinates.')
})
export type OutsideNamedTowns = z.output<typeof OutsideNamedTownsSchema>

export const HomeResultSchema = z.object({
  id: z.string(),
  address: z.string(),
  city: z.string().nullable(),
  state: z.string().nullable(),
  zip_code: z.string().nullable(),
  latitude: z.number().nullable(),
  longitude: z.number().nullable(),
  property_type: z.string().nullable(),
  price: z.number().nullable().describe('Asking price, or monthly rent for rentals, in US dollars.'),
  bedrooms: z.number().nullable(),
  bathrooms: z.number().nullable(),
  square_feet: z.number().nullable(),
  lot_size: z.number().nullable().describe('Square feet.'),
  year_built: z.number().nullable(),
  hoa_fee: z.number().nullable().describe('Monthly, US dollars.'),
  days_on_market: z.number().nullable(),
  listed_date: z.string().nullable(),
  status: z.string().nullable(),
  stretch_price: z.boolean().describe('True when the price is above price.max but within price_stretch_max.'),
  score: z.number().min(0).max(1).describe('Share of scored criteria this home meets, weighted; 1 when none were scored.'),
  distances: z.array(HomeDistanceSchema).describe('One entry per `near` item, requirements first.'),
  quiet_street: HomeQuietStreetSchema.nullable().describe('null when not requested or not measured.'),
  matched: z.array(CriterionIdSchema).describe('Scored criteria this home meets.'),
  missed: z.array(CriterionIdSchema).describe('Scored criteria this home does not meet.'),
  unknown: z.array(CriterionIdSchema).describe('Criteria whose value is missing for this home.'),
  not_applicable: z.array(CriterionIdSchema).describe('Hard filters that do not apply to this kind of home (lot size for a condo or apartment); it was kept without being checked.'),
  why: z.string().describe('One line explaining the match.'),
  outside_named_towns: OutsideNamedTownsSchema.optional().describe('Set only when the user named towns and this listing gives a different city in its address. '
    + 'It is within the distance searched around a named town, so it may still lie in that town under a postal name: describe it as "listed in <listed_city>", not as outside the town.')
})
export type HomeResult = z.output<typeof HomeResultSchema>

export const AppliedCriterionSchema = z.object({
  id: CriterionIdSchema,
  label: z.string(),
  ran_at: FilterStageSchema
})
export type AppliedCriterion = z.output<typeof AppliedCriterionSchema>

export const MeasuredValueSchema = z.object({
  home_id: z.string(),
  value: measuredValue.describe('Miles for distances, true/false for yes-no checks, the listing value for ranges.'),
  met: z.boolean().nullable()
})
export type MeasuredValue = z.output<typeof MeasuredValueSchema>

export const ScoredCriterionSchema = z.object({
  id: CriterionIdSchema,
  label: z.string(),
  preference: z.boolean().describe('True for nice-to-haves, false for stated requirements that are scored.'),
  source: ScoreSourceSchema,
  measured: z.array(MeasuredValueSchema).describe('Value for each returned home, in result order.')
})
export type ScoredCriterion = z.output<typeof ScoredCriterionSchema>

export const UnverifiedCriterionSchema = z.object({
  id: CriterionIdSchema,
  label: z.string(),
  preference: z.boolean(),
  reason: z.string()
})
export type UnverifiedCriterion = z.output<typeof UnverifiedCriterionSchema>

export const CriteriaReportSchema = z.object({
  applied: z.array(AppliedCriterionSchema).describe('Hard filters, in the order they ran.'),
  scored: z.array(ScoredCriterionSchema).describe('Criteria used to rank homes; they never remove any.'),
  unverified: z.array(UnverifiedCriterionSchema).describe('Criteria this server could not check, with why.'),
  map_data: z.string().optional().describe('What the distances and street checks were measured on, and how old it is.')
})
export type CriteriaReport = z.output<typeof CriteriaReportSchema>

export const FunnelHardStepSchema = z.object({
  id: CriterionIdSchema,
  label: z.string(),
  ran_at: FilterStageSchema,
  remaining: z.number().int().min(0).describe('Homes left after this filter.'),
  removed: z.number().int().min(0),
  unknown_kept: z.number().int().min(0).describe('Homes kept because the listing lacks this value.'),
  missing_removed: z.number().int().min(0).describe('Of `removed`, homes removed because the listing lacks this value (for example land with no bedroom count).'),
  not_applicable_kept: z.number().int().min(0).describe('Homes kept without a check because this filter does not apply to their property type (lot size for condos and apartments).')
})
export type FunnelHardStep = z.output<typeof FunnelHardStepSchema>

export const FunnelSoftCountSchema = z.object({
  id: CriterionIdSchema,
  label: z.string(),
  preference: z.boolean(),
  met: z.number().int().min(0),
  not_met: z.number().int().min(0),
  unknown: z.number().int().min(0)
})
export type FunnelSoftCount = z.output<typeof FunnelSoftCountSchema>

export const FunnelSchema = z.object({
  fetched: z.number().int().min(0).describe('Distinct listings the source returned before local checks.'),
  hard: z.array(FunnelHardStepSchema).describe('Homes left after each hard filter, in order.'),
  soft: z.array(FunnelSoftCountSchema).describe('Of all `total_found` matches (not only the returned homes), how many meet each scored criterion.')
})
export type Funnel = z.output<typeof FunnelSchema>

export const AppliedFiltersSchema = z.object({
  lines: z.array(z.string()).describe('One line per criterion, exactly as used.'),
  instruction: z.string()
})
export type AppliedFilters = z.output<typeof AppliedFiltersSchema>

export const SearchHomesOutputSchema = z.object({
  homes: z.array(HomeResultSchema),
  criteria_report: CriteriaReportSchema,
  funnel: FunnelSchema,
  applied_filters: AppliedFiltersSchema,
  summary: z.string().describe('The match count as one plain sentence, shown to the user word for word in the widget. Say the same numbers when saying how many homes were found.'),
  summary_instruction: z.string().describe('How to report `summary` to the user.'),
  total_found: z.number().int().min(0).describe('Homes that passed every hard filter, before the limit.'),
  returned: z.number().int().min(0),
  capped: z.boolean().describe('True when the source returned a full page (500 listings): the counts cover only those 500 and more homes may exist. Suggest a smaller area or price range.'),
  from_cache: z.boolean(),
  data_as_of: z.string().nullable(),
  spend_cap_reached: z.boolean().describe('True when only cached data could be used.'),
  notices: z.array(z.string())
})
export type SearchHomesOutput = z.output<typeof SearchHomesOutputSchema>
