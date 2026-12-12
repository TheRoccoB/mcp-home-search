// Plain-English labels for criteria and values. Pure string building, US conventions.
import type { ListingType, NumericRange, PlaceKind } from './schema.js'

const PLACE_NAMES: Record<PlaceKind, string> = {
  park: 'a park',
  playground: 'a playground',
  grocery: 'a grocery store',
  transit_stop: 'a transit stop',
  school: 'a school',
  hospital: 'a hospital',
  pharmacy: 'a pharmacy',
  library: 'a library'
}

/** "a park", "a transit stop". */
export function placeName(kind: PlaceKind): string {
  return PLACE_NAMES[kind]
}

/** 1234.5 -> "1,235". */
export function formatNumber(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

/** 450000 -> "$450,000". */
export function formatMoney(n: number): string {
  return `$${formatNumber(n)}`
}

/** 0.25 -> "0.25 mi", 1.26 -> "1.3 mi", 12.4 -> "12 mi". */
export function formatMiles(n: number): string {
  const places = n < 1 ? 100 : n < 10 ? 10 : 1
  return `${Math.round(n * places) / places} mi`
}

/** Bathrooms keep their half: 2.5 -> "2.5". */
function formatCount(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10)
}

/**
 * Generic range wording: "A to B unit", "A+ unit", "up to B unit".
 * `fmt` formats each bound; `unit` follows the numbers.
 */
function formatRange(range: NumericRange, fmt: (n: number) => string, unit: string): string {
  const tail = unit ? ` ${unit}` : ''
  if (range.min !== undefined && range.max !== undefined) {
    if (range.min === range.max) return `${fmt(range.min)}${tail}`
    return `${fmt(range.min)} to ${fmt(range.max)}${tail}`
  }
  if (range.min !== undefined) return `${fmt(range.min)}+${tail}`
  if (range.max !== undefined) return `up to ${fmt(range.max)}${tail}`
  return `any${tail}`
}

/** The fields that hold ranges. */
export type RangeField = 'price' | 'bedrooms' | 'bathrooms' | 'square_feet' | 'lot_size' | 'year_built' | 'days_on_market'

/** Label for a range criterion, e.g. "3+ bedrooms", "price up to $450,000", "built 2000 or later". */
export function rangeLabel(field: RangeField, range: NumericRange, listingType: ListingType): string {
  switch (field) {
    case 'price': {
      const money = formatRange(range, formatMoney, '')
      return listingType === 'rent' ? `rent ${money} a month` : `price ${money}`
    }
    case 'bedrooms':
      return formatRange(range, formatCount, 'bedrooms')
    case 'bathrooms':
      return formatRange(range, formatCount, 'bathrooms')
    case 'square_feet':
      return formatRange(range, formatNumber, 'sq ft')
    case 'lot_size':
      return `lot ${formatRange(range, formatNumber, 'sq ft')}`
    case 'year_built':
      if (range.min !== undefined && range.max !== undefined) return `built ${range.min} to ${range.max}`
      if (range.min !== undefined) return `built ${range.min} or later`
      return `built ${range.max} or earlier`
    case 'days_on_market':
      if (range.min !== undefined && range.max !== undefined) return `on the market ${range.min} to ${range.max} days`
      if (range.min !== undefined) return `on the market ${range.min}+ days`
      return `on the market up to ${range.max} days`
  }
}

/** Joins a list as "a", "a or b", "a, b or c". */
export function joinOr(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? ''
  return `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`
}
