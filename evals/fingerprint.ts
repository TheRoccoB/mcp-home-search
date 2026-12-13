// Fingerprints that tell whether a stored model-layer result still matches what it tested.
//
// A model run is judged on the prompt the model saw, the arguments and comparison rules of its
// case, and the tool descriptions and input schemas it read. Each stored result keeps its case's
// fingerprint and each run keeps the tools' fingerprint; when either differs from today's, the
// report marks the result as stale (it needs a rerun) instead of presenting it as current.
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { SearchHomesInputSchema } from '../src/core/index.js'
import { EstimatePaymentInputSchema, GetHomeDetailsInputSchema } from '../src/search/index.js'
import { ESTIMATE_PAYMENT_DESCRIPTION, GET_HOME_DETAILS_DESCRIPTION, SEARCH_HOMES_DESCRIPTION } from '../src/tools/descriptions.js'
import type { EvalCase } from './cases.js'

/** JSON with object keys sorted, so the same content always gives the same text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
    return `{${entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

const short = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16)

/** What a model-layer result of this case depends on: the prompt the model saw and how it is judged. */
export function caseFingerprint(c: EvalCase, prompt: string): string {
  return short(canonicalJson({ prompt, args: c.args, compare: c.compare, expect_status: c.expect.status }))
}

/** The tool descriptions and input schemas the model reads. */
export function toolsFingerprint(): string {
  return short(canonicalJson({
    descriptions: [SEARCH_HOMES_DESCRIPTION, GET_HOME_DETAILS_DESCRIPTION, ESTIMATE_PAYMENT_DESCRIPTION],
    inputs: [SearchHomesInputSchema, GetHomeDetailsInputSchema, EstimatePaymentInputSchema].map(s => z.toJSONSchema(s, { io: 'input' }))
  }))
}
