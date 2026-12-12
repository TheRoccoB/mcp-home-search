// Synthetic listings for core tests. Made-up addresses and ids; shaped like RentCast records.
import type { EnrichmentData, HomeEnrichment, Listing } from '../../../src/core/index.js'

let counter = 0

export function listing(overrides: Partial<Listing> = {}): Listing {
  counter++
  return {
    id: `test-${counter}`,
    formattedAddress: `${100 + counter} Example Ave, Seattle, WA 98103`,
    addressLine1: `${100 + counter} Example Ave`,
    city: 'Seattle',
    state: 'WA',
    zipCode: '98103',
    latitude: 47.66,
    longitude: -122.34,
    propertyType: 'Single Family',
    bedrooms: 3,
    bathrooms: 2,
    squareFootage: 1800,
    lotSize: 4000,
    yearBuilt: 2005,
    hoa: null,
    status: 'Active',
    price: 900000,
    listingType: 'Standard',
    listedDate: '2026-11-01T00:00:00.000Z',
    daysOnMarket: 40,
    ...overrides
  }
}

/**
 * Twelve Seattle homes. Price and beds cut the pool to eight, built-after-2000 to five.
 * None is within a quarter mile of a park or on a quiet street.
 */
export function seattleListings(): Listing[] {
  return [
    listing({ id: 'sea-01', price: 850000, bedrooms: 3, yearBuilt: 2004 }),
    listing({ id: 'sea-02', price: 1150000, bedrooms: 4, yearBuilt: 2012 }),
    listing({ id: 'sea-03', price: 990000, bedrooms: 3, yearBuilt: 1998 }),
    listing({ id: 'sea-04', price: 720000, bedrooms: 3, yearBuilt: 1962 }),
    listing({ id: 'sea-05', price: 1080000, bedrooms: 5, yearBuilt: 2019 }),
    listing({ id: 'sea-06', price: 640000, bedrooms: 2, yearBuilt: 2015 }),
    listing({ id: 'sea-07', price: 1400000, bedrooms: 4, yearBuilt: 2021 }),
    listing({ id: 'sea-08', price: 930000, bedrooms: 3, yearBuilt: 2001 }),
    listing({ id: 'sea-09', price: 1010000, bedrooms: 4, yearBuilt: 1979 }),
    listing({ id: 'sea-10', price: 560000, bedrooms: 1, yearBuilt: 2008, propertyType: 'Condo' }),
    listing({ id: 'sea-11', price: 1250000, bedrooms: 3, yearBuilt: 2010 }),
    listing({ id: 'sea-12', price: 880000, bedrooms: 3, yearBuilt: 2003 })
  ]
}

/** Enrichment where nothing is close to a park and every street is busy. */
export function busyEnrichment(listings: readonly Listing[]): EnrichmentData {
  const homes = new Map<string, HomeEnrichment>()
  listings.forEach((l, i) => {
    homes.set(l.id, {
      nearest: { park: { miles: 0.6 + i * 0.1 } },
      quietStreet: { quiet: false, roadClass: 'primary', milesToMajorRoad: 0 }
    })
  })
  return { homes }
}
