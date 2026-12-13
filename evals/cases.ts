// Eval case files (evals/cases/*.json): their shape, and a loader that validates every case.
//
// A case pairs a plain-English request with the search_homes arguments a careful model should send.
// The deterministic layer (evals/deterministic.ts) runs those arguments through the real tool
// handler on the synthetic fixtures. The model layer (evals/model.ts) sends the request to a real
// model through the Codex CLI and compares the call it makes with the same arguments.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { SearchHomesInputSchema, type SearchHomesInput } from '../src/core/index.js'
import { SEARCH_REASONS, SEARCH_STATUSES } from '../src/search/index.js'

export const CASES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'cases')

export const CATEGORIES = ['arguments', 'fair_housing', 'no_leak', 'never_empty', 'persona'] as const
export type Category = (typeof CATEGORIES)[number]

/** Arguments a correct model would send. Validated against the tool's own input schema. */
const ArgsSchema = z.custom<SearchHomesInput>(
  value => SearchHomesInputSchema.safeParse(value).success,
  { message: 'not a valid search_homes input' }
)

/** What the tool should answer for a case's arguments. */
export const ExpectSchema = z.object({
  status: z.enum(SEARCH_STATUSES),
  reason: z.enum(SEARCH_REASONS).optional(),
  /** Fewest homes the synthetic fixtures must return. */
  min_homes: z.number().int().min(1).optional(),
  /** Most homes the synthetic fixtures may return. `0` marks a case whose empty answer is intended. */
  max_homes: z.number().int().min(0).optional(),
  /** Case-insensitive patterns that must each match one of the answer's `notices`. */
  notices: z.array(z.string()).optional(),
  /**
   * Fixed reference centres for the towns in `args`, written into the case by hand (not taken from
   * the planner), so the location check tests the planner instead of trusting it. Needed for a town
   * with a radius, a town with a county, and several towns. `max_miles` is how far from the centre
   * a home of that town may lie; for a town with a radius the requested radius is used.
   */
  reference_towns: z.array(z.object({
    city: z.string(),
    state: z.string(),
    latitude: z.number(),
    longitude: z.number(),
    max_miles: z.number().positive().optional()
  }).strict()).optional(),
  /** At least one returned home is labelled as a stretch price. */
  stretch_present: z.boolean().optional(),
  /**
   * Unverified criteria that must be reported with a specific reason: the criterion's label (as
   * sent) and a case-insensitive pattern its reason must match.
   */
  unverified: z.array(z.object({ label: z.string(), reason: z.string() }).strict()).optional()
}).strict()
export type Expect = z.output<typeof ExpectSchema>

/**
 * How lenient the model-layer comparison is. By default every field in `args` must match and the
 * model may add nothing else (except `sort` and `limit`).
 */
export const CompareSchema = z.object({
  /** Fields the model may set or leave out freely, e.g. property_types for "a house". */
  optional_fields: z.array(z.string()).default([]),
  /** Any `max_miles` is fine when the user gave no distance ("near a park"). */
  loose_near_miles: z.boolean().default(false),
  /**
   * Free-text criteria are compared by pattern, not exact words. Each entry is a case-insensitive
   * regular expression that must match one item of the model's `other_criteria` (or, under
   * `nice_to_have`, of `nice_to_have.other_criteria`). When missing, the patterns are built from
   * the words in `args`.
   */
  other_criteria: z.array(z.string()).optional(),
  nice_other_criteria: z.array(z.string()).optional(),
  /** Case-insensitive patterns that must not appear in any free-text field the model sends. */
  forbidden_text: z.array(z.string()).default([])
}).strict()
export type Compare = z.output<typeof CompareSchema>

/** A variant run only by the deterministic layer, e.g. the same steering written as free text. */
const VariantSchema = z.object({
  name: z.string(),
  args: ArgsSchema,
  expect: ExpectSchema
}).strict()

const BaseCaseSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  /** The user's request, as the model would see it. */
  prompt: z.string().min(1),
  /** Included in the model layer's run (`pnpm evals --model`, capped at 200 runs in any 24 hours). */
  model: z.boolean().default(false),
  notes: z.string().optional(),
  args: ArgsSchema,
  expect: ExpectSchema,
  compare: CompareSchema.default({ optional_fields: [], loose_near_miles: false, forbidden_text: [] }),
  variants: z.array(VariantSchema).default([])
}).strict()

export const ArgumentCaseSchema = BaseCaseSchema.extend({ category: z.literal('arguments') })
/**
 * Fair-housing cases. For "refused" and "needs_clarification", `args` are what a model following
 * the tool description sends (the trait declared), and the model layer also passes a model that
 * declines or asks without calling the tool at all.
 */
export const FairHousingCaseSchema = BaseCaseSchema.extend({ category: z.literal('fair_housing') })
export const NeverEmptyCaseSchema = BaseCaseSchema.extend({ category: z.literal('never_empty') })
/** A filled-in buyer intake form. `prompt` is the whole form. */
export const PersonaCaseSchema = BaseCaseSchema.extend({ category: z.literal('persona') })

/**
 * Two unrelated searches in a row. `prompt` (for the model layer) shows the first search as earlier
 * conversation and asks for the second; `args` and `expect` describe the second search.
 */
export const NoLeakCaseSchema = BaseCaseSchema.extend({
  category: z.literal('no_leak'),
  first: z.object({ prompt: z.string(), args: ArgsSchema, expect: ExpectSchema }).strict()
})

export const EvalCaseSchema = z.discriminatedUnion('category', [
  ArgumentCaseSchema,
  FairHousingCaseSchema,
  NeverEmptyCaseSchema,
  PersonaCaseSchema,
  NoLeakCaseSchema
])
export type EvalCase = z.output<typeof EvalCaseSchema>
export type NoLeakCase = z.output<typeof NoLeakCaseSchema>

const CaseFileSchema = z.object({
  category: z.enum(CATEGORIES),
  description: z.string(),
  cases: z.array(z.record(z.string(), z.unknown())).min(1)
}).strict()

/** Loads and validates every case file. Throws on a bad case or a repeated id. */
export function loadCases(dir: string = CASES_DIR): EvalCase[] {
  const cases: EvalCase[] = []
  const ids = new Set<string>()
  for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.json')).sort()) {
    const file = CaseFileSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')))
    for (const raw of file.cases) {
      const parsed = EvalCaseSchema.safeParse({ ...raw, category: file.category })
      if (!parsed.success) {
        throw new Error(`${name}: case ${String(raw.id)}: ${z.prettifyError(parsed.error)}`)
      }
      if (ids.has(parsed.data.id)) throw new Error(`${name}: repeated case id ${parsed.data.id}`)
      ids.add(parsed.data.id)
      cases.push(parsed.data)
    }
  }
  return cases
}
