// Places: resolve town names to coordinates and plan radius searches across several towns.
export {
  DEFAULT_GAZETTEER_PATH,
  Gazetteer,
  getGazetteer,
  loadGazetteer,
  parseGazetteerTsv,
  placeLabel,
  type Place,
  type PlaceKind
} from './gazetteer.js'
export { boundingBoxCenter, haversineMiles, type LatLon } from './geo.js'
export { normalizeName } from './normalize.js'
export {
  DEFAULT_MAX_SEARCHES,
  DEFAULT_MAX_SEARCH_RADIUS_MILES,
  MAX_SEARCH_RADIUS_MILES,
  MAX_TOWNS,
  nearestNamedTown,
  planTownSearches,
  townArea,
  townRadiusMiles,
  type PlanOptions,
  type SearchArea,
  type TownArea,
  type TownMatch,
  type TownSearchPlan
} from './plan.js'
export {
  parseTownQuery,
  resolveTown,
  toCandidate,
  type TownCandidate,
  type TownQuery,
  type TownResolution
} from './resolve.js'
export { STATE_NAMES, stateCode } from './states.js'
export { planSearchForTowns, type TownsPlanResult } from './towns.js'
