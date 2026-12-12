import { z } from 'zod'
import { RENTAL_PROPERTY_TYPES, SALE_PROPERTY_TYPES } from './schema.js'

// A listings query in our own terms, and its translation into RentCast's query string
// (https://developers.rentcast.io/reference/search-queries):
// - ranges are `min:max`, both inclusive, `*` for an open end (`bedrooms=3:*`);
// - several values are joined with `|` (`propertyType=Condo|Townhouse`);
// - city and state are case-sensitive, so they are sent exactly as given (state upper-cased);
// - `limit` is always sent, because RentCast documents two different defaults (5 and 50).

export const RENTCAST_MAX_LIMIT = 500
export const RENTCAST_MAX_RADIUS_MILES = 100

export const LISTING_KINDS = ['sale', 'rental'] as const
export type ListingKind = typeof LISTING_KINDS[number]

export const ENDPOINTS: Record<ListingKind, string> = {
  sale: '/v1/listings/sale',
  rental: '/v1/listings/rental/long-term'
}

const finite = z.number().finite()

/** Either an inclusive range (either end may be left open) or a list of exact values. */
export const numericFilterSchema = z.union([
  z.object({ min: finite.nonnegative().optional(), max: finite.nonnegative().optional() })
    .strict()
    .refine(r => r.min !== undefined || r.max !== undefined, 'give min, max or both')
    .refine(r => r.min === undefined || r.max === undefined || r.min <= r.max, 'min must not exceed max'),
  z.object({ values: z.array(finite.nonnegative()).min(1).max(20) }).strict()
])
export type NumericFilter = z.infer<typeof numericFilterSchema>

const rangeOnlySchema = z.object({ min: z.number().int().min(1).optional(), max: z.number().int().min(1).optional() })
  .strict()
  .refine(r => r.min !== undefined || r.max !== undefined, 'give min, max or both')
  .refine(r => r.min === undefined || r.max === undefined || r.min <= r.max, 'min must not exceed max')

export const locationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('city'),
    // Case-sensitive at RentCast: "Austin", not "austin".
    city: z.string().trim().min(1).max(100),
    state: z.string().trim().regex(/^[A-Za-z]{2}$/, 'two-letter state code').transform(s => s.toUpperCase())
  }).strict(),
  z.object({
    kind: z.literal('zip'),
    zipCode: z.string().trim().regex(/^\d{5}$/, 'five-digit ZIP code')
  }).strict(),
  z.object({
    kind: z.literal('radius'),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    radiusMiles: z.number().positive().max(RENTCAST_MAX_RADIUS_MILES)
  }).strict()
])
export type ListingLocation = z.infer<typeof locationSchema>

export const listingQuerySchema = z.object({
  kind: z.enum(LISTING_KINDS),
  location: locationSchema,
  propertyTypes: z.array(z.enum(SALE_PROPERTY_TYPES)).min(1).optional(),
  price: numericFilterSchema.optional(),
  bedrooms: numericFilterSchema.optional(),
  bathrooms: numericFilterSchema.optional(),
  squareFootage: numericFilterSchema.optional(),
  lotSize: numericFilterSchema.optional(),
  yearBuilt: numericFilterSchema.optional(),
  /** Days since listed. RentCast supports a range here, not a list. */
  daysOld: rangeOnlySchema.optional(),
  status: z.enum(['Active', 'Inactive']).default('Active'),
  limit: z.number().int().min(1).max(RENTCAST_MAX_LIMIT).default(RENTCAST_MAX_LIMIT),
  offset: z.number().int().min(0).default(0)
}).strict().superRefine((q, ctx) => {
  if (q.kind === 'rental' && q.propertyTypes) {
    for (const t of q.propertyTypes) {
      if (!(RENTAL_PROPERTY_TYPES as readonly string[]).includes(t)) {
        ctx.addIssue({ code: 'custom', path: ['propertyTypes'], message: `${t} is not a rental property type` })
      }
    }
  }
})

/** What callers pass in (defaults may be left out). */
export type ListingQueryInput = z.input<typeof listingQuerySchema>
/** A validated query with defaults filled in. */
export type ListingQuery = z.output<typeof listingQuerySchema>

const FILTER_FIELDS = ['price', 'bedrooms', 'bathrooms', 'squareFootage', 'lotSize', 'yearBuilt'] as const

function roundTo(n: number, places: number): number {
  const f = 10 ** places
  return Math.round(n * f) / f
}

function normalizeFilter(f: NumericFilter): NumericFilter {
  if ('values' in f) return { values: [...new Set(f.values)].sort((a, b) => a - b) }
  const out: { min?: number, max?: number } = {}
  if (f.min !== undefined) out.min = f.min
  if (f.max !== undefined) out.max = f.max
  return out
}

/**
 * Validates a query and puts it in canonical form: coordinates rounded to 4 decimals (about 11 m),
 * radius to 2, lists sorted and de-duplicated. Two queries that mean the same thing normalize to
 * the same object, so they share a cache entry; the request is built from the normalized form.
 */
export function normalizeQuery(input: ListingQueryInput): ListingQuery {
  const q = listingQuerySchema.parse(input)
  const location: ListingLocation = q.location.kind === 'radius'
    ? {
        kind: 'radius',
        latitude: roundTo(q.location.latitude, 4),
        longitude: roundTo(q.location.longitude, 4),
        radiusMiles: roundTo(q.location.radiusMiles, 2)
      }
    : q.location
  const out: ListingQuery = { ...q, location }
  if (q.propertyTypes) out.propertyTypes = [...new Set(q.propertyTypes)].sort()
  for (const field of FILTER_FIELDS) {
    const f = q[field]
    if (f) out[field] = normalizeFilter(f)
  }
  return out
}

function formatNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : String(roundTo(n, 4))
}

/** RentCast's syntax for one filter: `3`, `3:*`, `*:500000`, `2:4` or `1|2|3`. */
export function formatFilter(f: NumericFilter): string {
  if ('values' in f) return f.values.map(formatNumber).join('|')
  if (f.min !== undefined && f.max !== undefined && f.min === f.max) return formatNumber(f.min)
  return `${f.min === undefined ? '*' : formatNumber(f.min)}:${f.max === undefined ? '*' : formatNumber(f.max)}`
}

/** The query string parameters for a normalized query, in a fixed order. */
export function toSearchParams(q: ListingQuery): URLSearchParams {
  const p = new URLSearchParams()
  const loc = q.location
  if (loc.kind === 'city') {
    p.set('city', loc.city)
    p.set('state', loc.state)
  } else if (loc.kind === 'zip') {
    p.set('zipCode', loc.zipCode)
  } else {
    p.set('latitude', String(loc.latitude))
    p.set('longitude', String(loc.longitude))
    p.set('radius', String(loc.radiusMiles))
  }
  if (q.propertyTypes) p.set('propertyType', q.propertyTypes.join('|'))
  for (const field of FILTER_FIELDS) {
    const f = q[field]
    if (f) p.set(field, formatFilter(f))
  }
  if (q.daysOld) {
    // A single daysOld value means "at most", so an open-ended minimum must be spelled as a range.
    p.set('daysOld', `${q.daysOld.min ?? 1}:${q.daysOld.max ?? '*'}`)
  }
  p.set('status', q.status)
  p.set('limit', String(q.limit))
  if (q.offset > 0) p.set('offset', String(q.offset))
  return p
}

/** The cache and ledger key: endpoint plus the exact query string sent. */
export function queryKey(q: ListingQuery): string {
  return `${ENDPOINTS[q.kind]}?${toSearchParams(q).toString()}`
}
