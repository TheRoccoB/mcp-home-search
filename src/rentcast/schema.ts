import { z } from 'zod'

// RentCast's listing record, as documented at
// https://developers.rentcast.io/reference/property-listings-schema (sale and long-term rental
// listings share it; for rentals `price` is the monthly rent). Every field is optional and may be
// null because real records leave many out. Unknown fields are kept, so a new RentCast field
// never breaks parsing.

export const SALE_PROPERTY_TYPES = [
  'Single Family',
  'Condo',
  'Townhouse',
  'Manufactured',
  'Multi-Family',
  'Apartment',
  'Land'
] as const
/** Long-term rentals take every sale type except Land. */
export const RENTAL_PROPERTY_TYPES = SALE_PROPERTY_TYPES.filter(t => t !== 'Land')
export type PropertyType = typeof SALE_PROPERTY_TYPES[number]

export const LISTING_TYPES = ['Standard', 'New Construction', 'Foreclosure', 'Short Sale'] as const
export const LISTING_STATUSES = ['Active', 'Inactive'] as const

const str = z.string().nullish()
const num = z.number().nullish()

const contactSchema = z.looseObject({
  name: str,
  phone: str,
  email: str,
  website: str
})

const historyEntrySchema = z.looseObject({
  event: str,
  price: num,
  listingType: str,
  listedDate: str,
  removedDate: str,
  daysOnMarket: num
})

export const listingSchema = z.looseObject({
  id: z.string(),
  formattedAddress: str,
  addressLine1: str,
  addressLine2: str,
  city: str,
  state: str,
  stateFips: str,
  zipCode: str,
  county: str,
  countyFips: str,
  latitude: num,
  longitude: num,
  propertyType: str,
  bedrooms: num,
  bathrooms: num,
  squareFootage: num,
  lotSize: num,
  yearBuilt: num,
  hoa: z.looseObject({ fee: num }).nullish(),
  status: str,
  price: num,
  listingType: str,
  listedDate: str,
  removedDate: str,
  createdDate: str,
  lastSeenDate: str,
  daysOnMarket: num,
  mlsName: str,
  mlsNumber: str,
  listingAgent: contactSchema.nullish(),
  listingOffice: contactSchema.nullish(),
  builder: z.looseObject({ name: str, development: str, phone: str, website: str }).nullish(),
  history: z.record(z.string(), historyEntrySchema).nullish()
})

export type RentCastListing = z.infer<typeof listingSchema>

export const listingArraySchema = z.array(listingSchema)
