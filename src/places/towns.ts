// One call for the search tool: resolve every named town, then plan the searches. If any town is
// ambiguous, unknown or malformed, nothing is planned and the problems come back for the model to
// clarify with the user, so no paid request is spent on a guess.

import { getGazetteer, type Gazetteer, type Place } from './gazetteer.js'
import { MAX_TOWNS, planTownSearches, type PlanOptions, type TownSearchPlan } from './plan.js'
import { resolveTown, type TownQuery, type TownResolution } from './resolve.js'

type Found = Extract<TownResolution, { status: 'found' }>
type Unresolved = Exclude<TownResolution, { status: 'found' }>

export type TownsPlanResult =
  | { status: 'planned', plan: TownSearchPlan, resolved: Found[] }
  | { status: 'needs_clarification', resolved: Found[], unresolved: Unresolved[] }

export function planSearchForTowns(
  inputs: readonly (string | TownQuery)[],
  options: PlanOptions & { gazetteer?: Gazetteer } = {}
): TownsPlanResult {
  if (inputs.length === 0) throw new Error('planSearchForTowns needs at least one town')
  if (inputs.length > MAX_TOWNS) throw new RangeError(`planSearchForTowns takes at most ${MAX_TOWNS} towns`)
  const gaz = options.gazetteer ?? getGazetteer()
  const results = inputs.map(input => resolveTown(input, gaz))
  const resolved = results.filter((r): r is Found => r.status === 'found')
  const unresolved = results.filter((r): r is Unresolved => r.status !== 'found')
  if (unresolved.length > 0) return { status: 'needs_clarification', resolved, unresolved }
  const places: Place[] = resolved.map(r => r.place)
  return { status: 'planned', plan: planTownSearches(places, options), resolved }
}
