// Writes SYNTHETIC RentCast fixtures to fixtures/rentcast/, one per planned query. Every home,
// street address, agent, office, builder and MLS number is made up; contact details use
// example.com and 555-01xx numbers. Records follow RentCast's documented listing schema
// (https://developers.rentcast.io/reference/property-listings-schema). Deterministic: the same
// seed writes the same files. scripts/record-fixtures.ts replaces them with recorded responses.
// Each file's query is the broad one a search sends (location, kind, Active, 500): every other hard
// filter runs on the server, so each area mixes types, sizes, ages, listing ages and HOA fees, and
// includes homes without some values (land has no bedrooms, condos no lot size), so every local
// filter removes some homes (tests/unit/search/funnel.test.ts checks this).
//
// Run: pnpm fixtures:synthetic
import fs from 'node:fs'
import path from 'node:path'
import { FIXTURES_DIR, type FixtureFile } from '../src/rentcast/fixtures.js'
import { milesBetween } from '../src/shared/geo.js'
import { FIXTURE_PLAN, type FixturePlanEntry } from '../src/rentcast/plan.js'
import { normalizeQuery, queryKey } from '../src/rentcast/query.js'
import type { PropertyType, RentCastListing } from '../src/rentcast/schema.js'

const RECORDED_AT = '2026-12-11T06:00:00.000Z'
const DAY = 86_400_000

// mulberry32: small seeded PRNG so the output is reproducible.
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface Place {
  city: string
  state: string
  stateFips: string
  county: string
  countyFips: string
  zips: string[]
  lat: number
  lng: number
  weight: number
}

interface PriceBand { min: number, max: number }

interface AreaSpec {
  seed: number
  count: number
  areaCode: string
  places: Place[]
  /** Miles of jitter around each place centre. */
  spreadMiles: number
  types: [PropertyType, number][]
  price: Partial<Record<PropertyType, PriceBand>>
  years: { min: number, max: number }
  lot: { min: number, max: number }
  maxDaysOnMarket: number
  rental: boolean
}

const austin: Place = { city: 'Austin', state: 'TX', stateFips: '48', county: 'Travis', countyFips: '453', zips: ['78702', '78704', '78721', '78723', '78727', '78729', '78731', '78741', '78745', '78748', '78751', '78757'], lat: 30.2672, lng: -97.7431, weight: 1 }
const denver: Place = { city: 'Denver', state: 'CO', stateFips: '08', county: 'Denver', countyFips: '031', zips: ['80202', '80203', '80205', '80206', '80209', '80210', '80211', '80218', '80219', '80220', '80224', '80237'], lat: 39.7392, lng: -104.9903, weight: 1 }
const seattle: Place = { city: 'Seattle', state: 'WA', stateFips: '53', county: 'King', countyFips: '033', zips: ['98103', '98105', '98107', '98112', '98115', '98117', '98118', '98122', '98125', '98126', '98133', '98144'], lat: 47.6262, lng: -122.3321, weight: 1 }
const boise: Place = { city: 'Boise', state: 'ID', stateFips: '16', county: 'Ada', countyFips: '001', zips: ['83702', '83703', '83704', '83705', '83706', '83709', '83713', '83714', '83716'], lat: 43.6150, lng: -116.2323, weight: 1 }
const marfa: Place = { city: 'Marfa', state: 'TX', stateFips: '48', county: 'Presidio', countyFips: '377', zips: ['79843'], lat: 30.3094, lng: -104.0206, weight: 1 }
const nj = (city: string, zips: string[], lat: number, lng: number, weight: number): Place =>
  ({ city, state: 'NJ', stateFips: '34', county: 'Mercer', countyFips: '021', zips, lat, lng, weight })
const mercer: Place[] = [
  nj('Hamilton', ['08619', '08690', '08691'], 40.2160, -74.6600, 4),
  nj('Trenton', ['08610', '08618', '08620', '08628', '08638'], 40.2200, -74.7400, 3),
  nj('Lawrenceville', ['08648'], 40.2973, -74.7296, 3),
  nj('Ewing', ['08618', '08628', '08638'], 40.2690, -74.7999, 3),
  nj('Mercerville', ['08619'], 40.2373, -74.6866, 1),
  nj('Pennington', ['08534'], 40.3284, -74.7907, 1),
  { city: 'Yardley', state: 'PA', stateFips: '42', county: 'Bucks', countyFips: '017', zips: ['19067'], lat: 40.2457, lng: -74.8460, weight: 1 }
]

const SPECS: Record<string, AreaSpec> = {
  'austin-tx-sale': {
    seed: 101,
    count: 72,
    areaCode: '512',
    places: [austin],
    spreadMiles: 8,
    rental: false,
    types: [['Single Family', 55], ['Condo', 18], ['Townhouse', 12], ['Multi-Family', 5], ['Manufactured', 4], ['Land', 6]],
    price: { 'Single Family': { min: 310_000, max: 1_450_000 }, 'Condo': { min: 210_000, max: 690_000 }, 'Townhouse': { min: 330_000, max: 780_000 }, 'Multi-Family': { min: 620_000, max: 1_300_000 }, 'Manufactured': { min: 140_000, max: 260_000 }, 'Land': { min: 90_000, max: 420_000 } },
    years: { min: 1948, max: 2026 },
    lot: { min: 4500, max: 14_000 },
    maxDaysOnMarket: 160
  },
  'denver-co-rental': {
    seed: 202,
    count: 64,
    areaCode: '303',
    places: [denver],
    spreadMiles: 6,
    rental: true,
    types: [['Apartment', 34], ['Condo', 18], ['Single Family', 30], ['Townhouse', 12], ['Multi-Family', 6]],
    price: { 'Apartment': { min: 1_250, max: 3_200 }, 'Condo': { min: 1_450, max: 3_400 }, 'Single Family': { min: 2_100, max: 4_900 }, 'Townhouse': { min: 1_900, max: 3_700 }, 'Multi-Family': { min: 1_400, max: 2_600 } },
    years: { min: 1905, max: 2025 },
    lot: { min: 3100, max: 9400 },
    maxDaysOnMarket: 75
  },
  'seattle-wa-sale': {
    seed: 303,
    count: 68,
    areaCode: '206',
    places: [seattle],
    spreadMiles: 6,
    rental: false,
    types: [['Single Family', 50], ['Townhouse', 22], ['Condo', 24], ['Multi-Family', 4]],
    price: { 'Single Family': { min: 685_000, max: 2_350_000 }, 'Townhouse': { min: 610_000, max: 1_150_000 }, 'Condo': { min: 349_000, max: 980_000 }, 'Multi-Family': { min: 1_100_000, max: 2_100_000 } },
    years: { min: 1902, max: 2026 },
    lot: { min: 2500, max: 7800 },
    maxDaysOnMarket: 120
  },
  'boise-id-sale': {
    seed: 404,
    count: 52,
    areaCode: '208',
    places: [boise],
    spreadMiles: 7,
    rental: false,
    types: [['Single Family', 70], ['Townhouse', 10], ['Condo', 8], ['Manufactured', 5], ['Land', 7]],
    price: { 'Single Family': { min: 365_000, max: 1_150_000 }, 'Townhouse': { min: 330_000, max: 560_000 }, 'Condo': { min: 245_000, max: 480_000 }, 'Manufactured': { min: 120_000, max: 280_000 }, 'Land': { min: 85_000, max: 390_000 } },
    years: { min: 1925, max: 2026 },
    lot: { min: 5200, max: 16_000 },
    maxDaysOnMarket: 140
  },
  'marfa-tx-sale': {
    seed: 505,
    count: 42,
    areaCode: '432',
    places: [marfa],
    spreadMiles: 2.5,
    rental: false,
    types: [['Single Family', 50], ['Land', 30], ['Manufactured', 14], ['Multi-Family', 6]],
    price: { 'Single Family': { min: 165_000, max: 1_250_000 }, 'Land': { min: 25_000, max: 260_000 }, 'Manufactured': { min: 55_000, max: 185_000 }, 'Multi-Family': { min: 340_000, max: 880_000 } },
    years: { min: 1910, max: 2024 },
    lot: { min: 7000, max: 45_000 },
    maxDaysOnMarket: 420
  },
  'mercer-nj-radius-sale': {
    seed: 606,
    count: 64,
    areaCode: '609',
    places: mercer,
    spreadMiles: 2,
    rental: false,
    types: [['Single Family', 62], ['Townhouse', 16], ['Condo', 12], ['Multi-Family', 6], ['Land', 4]],
    price: { 'Single Family': { min: 255_000, max: 950_000 }, 'Townhouse': { min: 260_000, max: 540_000 }, 'Condo': { min: 175_000, max: 420_000 }, 'Multi-Family': { min: 290_000, max: 620_000 }, 'Land': { min: 70_000, max: 310_000 } },
    years: { min: 1920, max: 2025 },
    lot: { min: 5000, max: 26_000 },
    maxDaysOnMarket: 150
  }
}

const STREET_NAMES = ['Oak', 'Maple', 'Cedar', 'Willow', 'Juniper', 'Aspen', 'Birch', 'Sycamore', 'Hawthorn', 'Larkspur', 'Meadow', 'Ridge', 'Brook', 'Hillcrest', 'Sunset', 'Lantern', 'Copper', 'Granite', 'Harbor', 'Orchard', 'Prairie', 'Quarry', 'Riverbend', 'Saddle', 'Thistle', 'Wren', 'Fenwick', 'Elmstead', 'Pinecrest', 'Driftwood']
const STREET_SUFFIXES = ['St', 'Ave', 'Dr', 'Ln', 'Ct', 'Rd', 'Way', 'Pl', 'Cir', 'Ter']
const FIRST_NAMES = ['Avery', 'Jordan', 'Morgan', 'Riley', 'Casey', 'Quinn', 'Rowan', 'Harper', 'Emerson', 'Sage', 'Parker', 'Reese', 'Drew', 'Blair', 'Kendall', 'Logan']
const LAST_NAMES = ['Fairbanks', 'Holloway', 'Lindqvist', 'Marchetti', 'Okafor', 'Pemberton', 'Quillfeather', 'Rasmussen', 'Thornbury', 'Vasquez-Lowe', 'Whitlock', 'Yardley-Moss', 'Abernathy', 'Castellane', 'Dunmore', 'Ellingwood']
const OFFICE_NAMES = ['Example Realty Group', 'Sample Street Realty', 'Placeholder Homes Brokerage', 'Demo Key Properties']
const MANAGER_NAMES = ['Example Property Management', 'Sample Rentals Co', 'Placeholder Leasing']
const DEVELOPMENTS = ['Example Ridge', 'Sample Creek', 'Demo Commons', 'Placeholder Park']

function build(name: string, plan: FixturePlanEntry, spec: AreaSpec): FixtureFile {
  const r = rng(spec.seed)
  const int = (min: number, max: number) => Math.floor(min + r() * (max - min + 1))
  const pick = <T>(items: readonly T[]): T => items[Math.floor(r() * items.length)]!
  const weighted = <T>(items: readonly [T, number][]): T => {
    let x = r() * items.reduce((s, [, w]) => s + w, 0)
    for (const [item, w] of items) {
      x -= w
      if (x <= 0) return item
    }
    return items[items.length - 1]![0]
  }
  const roundTo = (n: number, step: number) => Math.round(n / step) * step
  const phone = () => `${spec.areaCode}55501${String(int(0, 99)).padStart(2, '0')}`
  const query = normalizeQuery(plan.query)
  const recordedMs = Date.parse(RECORDED_AT)
  const used = new Set<string>()
  const listings: RentCastListing[] = []

  while (listings.length < spec.count) {
    const place = weighted(spec.places.map(p => [p, p.weight] as [Place, number]))
    // Jitter around the place centre; one degree of latitude is about 69 miles.
    const angle = r() * 2 * Math.PI
    const dist = Math.sqrt(r()) * spec.spreadMiles
    const lat = place.lat + (dist * Math.cos(angle)) / 69
    const lng = place.lng + (dist * Math.sin(angle)) / (69 * Math.cos((place.lat * Math.PI) / 180))
    if (query.location.kind === 'radius'
      && milesBetween(query.location.latitude, query.location.longitude, lat, lng) > query.location.radiusMiles - 0.2) continue

    const type = weighted(spec.types)
    const isLand = type === 'Land'
    const isUnit = type === 'Condo' || type === 'Apartment'
    const street = `${int(100, 9899)} ${pick(STREET_NAMES)} ${pick(STREET_SUFFIXES)}`
    const unit = isUnit ? `${pick(['Apt', 'Unit', '#'])} ${int(1, 4)}${String(int(1, 24)).padStart(2, '0')}` : null
    const zip = pick(place.zips)
    const formattedAddress = `${street}${unit ? `, ${unit}` : ''}, ${place.city}, ${place.state} ${zip}`
    const id = formattedAddress.replace(/ /g, '-')
    if (used.has(id)) continue
    used.add(id)

    const band = spec.price[type]!
    const skew = r() ** 1.6 // more homes at the lower end, as in a real market
    const price = spec.rental
      ? roundTo(band.min + skew * (band.max - band.min), 25)
      : roundTo(band.min + skew * (band.max - band.min), band.max > 200_000 ? 5000 : 500)

    let bedrooms: number | undefined
    let bathrooms: number | undefined
    let squareFootage: number | undefined
    let yearBuilt: number | undefined
    if (!isLand) {
      bedrooms = type === 'Apartment' || type === 'Condo'
        ? weighted([[0, 8], [1, 40], [2, 40], [3, 12]])
        : type === 'Multi-Family' ? int(4, 8) : weighted([[2, 15], [3, 40], [4, 32], [5, 10], [6, 3]])
      if (type === 'Single Family' && price > band.min + 0.6 * (band.max - band.min)) bedrooms = Math.max(bedrooms, 4)
      bathrooms = Math.max(1, Math.min(bedrooms + 1, bedrooms - 1 + pick([0, 0.5, 1, 1, 1.5, 2])))
      if (bedrooms === 0) bathrooms = 1
      const perBedroom = isUnit ? int(260, 380) : int(330, 520)
      squareFootage = roundTo((bedrooms === 0 ? 480 : (isUnit ? 300 : 380) + bedrooms * perBedroom) * (0.85 + skew * 0.5), 1)
      yearBuilt = int(spec.years.min, spec.years.max)
    }

    const listingType = spec.rental
      ? 'Standard'
      : weighted<NonNullable<RentCastListing['listingType']>>(isLand
          ? [['Standard', 95], ['Foreclosure', 5]]
          : [['Standard', 84], ['New Construction', 9], ['Foreclosure', 4], ['Short Sale', 3]])
    if (listingType === 'New Construction') yearBuilt = int(2025, 2026)

    const daysOnMarket = int(1, spec.maxDaysOnMarket)
    const lastSeenMs = recordedMs - int(0, 2) * DAY - int(0, 20) * 3_600_000 - int(0, 3_599_999)
    const listedMs = Math.floor((lastSeenMs - daysOnMarket * DAY) / DAY) * DAY
    const listedDate = new Date(listedMs).toISOString()
    const relisted = r() < 0.2
    const createdMs = relisted ? listedMs - int(60, 900) * DAY : listedMs
    const history: NonNullable<RentCastListing['history']> = {}
    if (relisted) {
      const earlierListed = createdMs
      const earlierDays = int(20, 120)
      history[new Date(earlierListed).toISOString().slice(0, 10)] = {
        event: spec.rental ? 'Rental Listing' : 'Sale Listing',
        price: roundTo(price * (1 + (r() - 0.3) * 0.12), spec.rental ? 25 : 1000),
        listingType: 'Standard',
        listedDate: new Date(earlierListed).toISOString(),
        removedDate: new Date(earlierListed + earlierDays * DAY).toISOString(),
        daysOnMarket: earlierDays
      }
    }
    history[listedDate.slice(0, 10)] = {
      event: spec.rental ? 'Rental Listing' : 'Sale Listing',
      price,
      listingType,
      listedDate,
      removedDate: null,
      daysOnMarket
    }

    const agentFirst = pick(FIRST_NAMES)
    const agentLast = pick(LAST_NAMES)
    const agentSlug = `${agentFirst}.${agentLast}`.toLowerCase().replace(/[^a-z.]/g, '')
    const onMls = !spec.rental || r() < 0.55
    const officeName = spec.rental && !onMls ? pick(MANAGER_NAMES) : pick(OFFICE_NAMES)

    const listing: RentCastListing = {
      id,
      formattedAddress,
      addressLine1: street,
      addressLine2: unit,
      city: place.city,
      state: place.state,
      stateFips: place.stateFips,
      zipCode: zip,
      county: place.county,
      countyFips: place.countyFips,
      latitude: Number(lat.toFixed(6)),
      longitude: Number(lng.toFixed(6)),
      propertyType: type
    }
    if (bedrooms !== undefined) listing.bedrooms = bedrooms
    if (bathrooms !== undefined) listing.bathrooms = bathrooms
    if (squareFootage !== undefined) listing.squareFootage = squareFootage
    if (!isUnit) {
      listing.lotSize = type === 'Townhouse'
        ? int(1100, 3200)
        : isLand ? int(spec.lot.min, spec.lot.max * 6) : int(spec.lot.min, spec.lot.max)
    }
    if (yearBuilt !== undefined) listing.yearBuilt = yearBuilt
    if (!spec.rental) {
      const hoaChance = type === 'Condo' ? 1 : type === 'Townhouse' ? 0.85 : type === 'Single Family' ? 0.25 : 0
      if (r() < hoaChance) {
        listing.hoa = { fee: type === 'Condo' ? int(180, 720) : type === 'Townhouse' ? int(70, 340) : int(20, 140) }
      }
    }
    Object.assign(listing, {
      status: 'Active',
      price,
      listingType,
      listedDate,
      removedDate: null,
      createdDate: new Date(createdMs).toISOString(),
      lastSeenDate: new Date(lastSeenMs).toISOString(),
      daysOnMarket
    })
    if (onMls) {
      listing.mlsName = 'SyntheticMLS'
      listing.mlsNumber = String(int(1_000_000, 9_999_999))
    }
    listing.listingAgent = {
      name: `${agentFirst} ${agentLast}`,
      phone: phone(),
      email: `${agentSlug}@example.com`,
      website: `https://example.com/agents/${agentSlug.replace('.', '-')}`
    }
    listing.listingOffice = {
      name: officeName,
      phone: phone(),
      email: 'office@example.com',
      website: 'https://example.com'
    }
    if (listingType === 'New Construction') {
      listing.builder = {
        name: 'Example Builders',
        development: pick(DEVELOPMENTS),
        phone: phone(),
        website: 'https://example.com/builder'
      }
    }
    listing.history = history
    listings.push(listing)
  }

  listings.sort((a, b) => (b.lastSeenDate ?? '').localeCompare(a.lastSeenDate ?? ''))
  return {
    synthetic: true,
    name,
    description: `SYNTHETIC data, not real listings: ${plan.description}. Every home, address, person, `
      + 'office and MLS number is made up. Replace with scripts/record-fixtures.ts.',
    kind: query.kind,
    query: plan.query,
    queryKey: queryKey(query),
    recordedAt: RECORDED_AT,
    response: {
      status: 200,
      headers: { 'x-limit': String(query.limit), 'x-offset': String(query.offset) },
      body: listings
    }
  }
}

const outDir = process.argv[2] ?? FIXTURES_DIR
fs.mkdirSync(outDir, { recursive: true })
for (const plan of FIXTURE_PLAN) {
  const spec = SPECS[plan.name]
  if (!spec) throw new Error(`no synthetic spec for ${plan.name}`)
  const fixture = build(plan.name, plan, spec)
  const file = path.join(outDir, `${plan.name}.json`)
  fs.writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`)
  console.log(`wrote ${file} (${fixture.response.body.length} synthetic listings)`)
}
