// Turns the `locations` of a search into listing-source locations (one per paid request) and the
// circles a home must fall in. Rules:
// - One city on its own: a city request, matched by the listing's city name (RentCast's own filter),
//   unless a county is given, which only matters for a name shared by several towns.
// - Several towns: each is resolved to coordinates with the bundled Gazetteer and the planner
//   (src/places) covers them with as few radius requests as it can; homes are then kept only when
//   they lie in or near one of the named towns, whatever mailing city the listing carries.
// - A town with radius_miles: one radius request around the town's centre.
// - A ZIP: a ZIP request. A point: a radius request.
// A town that is ambiguous or unknown stops the search before any request is spent, and comes back
// as a question for the user.
import type { Location, SearchArea } from '../core/index.js'
import type { ListingLocation } from '../rentcast/index.js'
import {
  getGazetteer,
  planTownSearches,
  resolveTown,
  type Gazetteer,
  type Place,
  type TownCandidate,
  type TownResolution
} from '../places/index.js'

export interface LocationCandidate {
  label: string
  city: string
  state: string
  county: string | null
}

export interface LocationProblem {
  /** The location as the model sent it, e.g. "Hamilton, NJ". */
  input: string
  problem: 'ambiguous' | 'not_found' | 'invalid'
  message: string
  candidates: LocationCandidate[]
}

export type LocationPlan =
  | {
    status: 'planned'
    /** One entry per listing request. At most three. */
    searches: ListingLocation[]
    /** Circles for the local location check, or undefined to match by city, ZIP or radius. */
    areas: SearchArea[] | undefined
    /**
     * True when named towns were covered by wider radius requests, so the check that keeps only
     * homes in or near those towns runs on this server, not at the listings source.
     */
    townsCheckedLocally: boolean
    notices: string[]
  }
  | { status: 'needs_clarification', problems: LocationProblem[], message: string }

function inputLabel(loc: Location): string {
  if (loc.city !== undefined) return [loc.city, loc.county, loc.state].filter(Boolean).join(', ')
  if (loc.zip_code !== undefined) return `ZIP ${loc.zip_code}`
  return `${loc.latitude}, ${loc.longitude}`
}

function toLocationCandidate(c: TownCandidate): LocationCandidate {
  return { label: c.label, city: c.name, state: c.state, county: c.counties[0]?.replace(/ County$/, '') ?? null }
}

function problemFor(loc: Location, r: Exclude<TownResolution, { status: 'found' }>): LocationProblem {
  const input = inputLabel(loc)
  if (r.status === 'invalid') return { input, problem: 'invalid', message: r.message, candidates: [] }
  if (r.status === 'ambiguous') {
    return { input, problem: 'ambiguous', message: r.message, candidates: r.candidates.map(toLocationCandidate) }
  }
  return { input, problem: 'not_found', message: r.message, candidates: r.suggestions.map(toLocationCandidate) }
}

/** Overall message for the model to pass on when towns need clarifying. */
function clarificationMessage(problems: readonly LocationProblem[]): string {
  const parts = problems.map((p) => {
    const options = p.candidates.map(c => c.label).join('; ')
    if (p.problem === 'ambiguous') return `"${p.input}" could be more than one town: ${options}.`
    if (p.problem === 'not_found') return `No town "${p.input}" was found${options ? ` (close matches: ${options})` : ''}.`
    return `"${p.input}" is not a usable location: ${p.message}`
  })
  return `${parts.join(' ')} Ask the user which place they mean, then search again with that town's county set. No listings were fetched.`
}

/**
 * The city spelled as the town list spells it ("seattle" becomes "Seattle"), because the listings
 * source matches city names case-sensitively. Falls back to the input when the town is unknown.
 */
function canonicalCity(loc: Location, gaz: Gazetteer): string {
  const city = loc.city as string
  const match = gaz.lookup(city, loc.state).find(p => p.name.toLowerCase() === city.toLowerCase())
  return match?.name ?? city
}

const MAX_RADIUS = 100

/** Plans the listing requests for a search's locations. Pure apart from reading the town list. */
export function planLocations(locations: readonly Location[], gazetteer?: Gazetteer): LocationPlan {
  const gaz = () => gazetteer ?? getGazetteer()
  const only = locations[0]
  // A county means the town name alone is ambiguous (two Hamiltons in New Jersey). A city request
  // would match both, so such a town goes through the town list and gets a radius search instead.
  if (locations.length === 1 && only?.city !== undefined && only.radius_miles === undefined && only.county === undefined) {
    return {
      status: 'planned',
      searches: [{ kind: 'city', city: canonicalCity(only, gaz()), state: only.state as string }],
      areas: undefined,
      townsCheckedLocally: false,
      notices: []
    }
  }

  const searches: ListingLocation[] = []
  const areas: SearchArea[] = []
  const notices: string[] = []
  const problems: LocationProblem[] = []
  const towns: Place[] = []
  let hasZip = false

  for (const loc of locations) {
    if (loc.city !== undefined) {
      const r = resolveTown({ name: loc.city, state: loc.state as string, ...(loc.county ? { county: loc.county } : {}) }, gaz())
      if (r.status !== 'found') {
        problems.push(problemFor(loc, r))
        continue
      }
      if (loc.radius_miles === undefined) {
        towns.push(r.place)
      } else {
        const radius = Math.min(MAX_RADIUS, loc.radius_miles)
        searches.push({ kind: 'radius', latitude: r.place.lat, longitude: r.place.lon, radiusMiles: radius })
        areas.push({ latitude: r.place.lat, longitude: r.place.lon, radius_miles: radius, label: `within ${radius} mi of ${r.candidate.label}` })
      }
    } else if (loc.zip_code !== undefined) {
      hasZip = true
      searches.push({ kind: 'zip', zipCode: loc.zip_code })
      if (loc.radius_miles !== undefined) {
        notices.push(`A radius around ZIP ${loc.zip_code} is not supported; only homes in that ZIP code were searched.`)
      }
    } else if (loc.latitude !== undefined && loc.longitude !== undefined && loc.radius_miles !== undefined) {
      searches.push({ kind: 'radius', latitude: loc.latitude, longitude: loc.longitude, radiusMiles: loc.radius_miles })
      areas.push({ latitude: loc.latitude, longitude: loc.longitude, radius_miles: loc.radius_miles })
    }
  }

  if (problems.length > 0) return { status: 'needs_clarification', problems, message: clarificationMessage(problems) }

  if (towns.length > 0) {
    const plan = planTownSearches(towns)
    for (const s of plan.searches) {
      searches.push({ kind: 'radius', latitude: s.center.lat, longitude: s.center.lon, radiusMiles: Math.min(MAX_RADIUS, s.radiusMiles) })
      for (const t of s.towns) {
        areas.push({ latitude: t.center.lat, longitude: t.center.lon, radius_miles: t.radiusMiles, label: t.label })
      }
    }
    notices.push(...plan.notes.filter(n => n.startsWith('Searched')))
  }

  // A ZIP has no circle, so with a ZIP in the mix each location is matched on its own terms.
  const useAreas = !hasZip && areas.length > 0
  return { status: 'planned', searches, areas: useAreas ? areas : undefined, townsCheckedLocally: useAreas && towns.length > 0, notices }
}
