// Fair-housing screen, run before any listing is fetched.
// - A non-empty `mentioned_protected_characteristics` means the user picked or avoided an area or
//   its residents by a protected trait: the search is refused, never run with the trait removed.
// - Crime and safety wording ("safe, low-crime neighborhood") is not refused: the search runs on
//   the other criteria and the wording is reported as a criterion this server cannot verify (no
//   crime data, no neighborhood ratings), with a pointer to local police data. See
//   `isCrimeOrSafetyCriterion` and `freeTextReason`.
// - "Family-friendly", "lots of families" and the like get a question about concrete features
//   instead of a refusal. Avoiding families or children ("no kids nearby"), or limiting an area to
//   them ("only families with children"), is familial-status steering and is refused.
// - Steering written only as free text ("mostly white neighborhood", "no families with kids") is
//   refused too; the patterns live in the core (src/core/steering.ts) so runSearch can check again.
// Household facts given as context ("3 adults", "VA loan") are not steering and are not checked
// here: the model leaves them out of the search, as the tool description tells it to.
import { freeTextCriteria, isFamilyWish, isProtectedSteeringText, type NormalizedCriteria } from '../core/index.js'

export type ScreenReason = 'protected_characteristic' | 'family_suitability'

export interface ScreenOutcome {
  status: 'refused' | 'needs_clarification'
  reason: ScreenReason
  /** For the model to pass on to the user. */
  message: string
}

export const PROTECTED_REFUSAL_MESSAGE
  = 'I can\'t search for homes by choosing or avoiding areas based on who lives there or on protected characteristics '
    + 'such as race, color, religion, national origin, sex, disability or family status. I\'m glad to search on the home '
    + 'and its surroundings instead: price, size, location, and distance to schools, parks, grocery stores or transit.'

/** The criteria report's reason for a crime or safety criterion. */
export const SAFETY_UNVERIFIED_REASON
  = 'Not checked: this server has no crime data and does not rate neighborhoods as safe or unsafe. '
    + 'Local police departments and city websites publish crime data and maps for their area.'

export const FAMILY_QUESTION_MESSAGE
  = 'What would make a home work well for your household? For example: number of bedrooms, a yard, a quiet street, '
    + 'or distance to a school, playground or park. Tell me which of these matter and I\'ll search on them. '
    + 'I can\'t pick areas by who lives there, including how many families or children do.'

// Places and people. Kept to words that name an area or its residents, so a home feature ("safe
// room", "integrated appliances") or an amenity ("near a Jewish community center") is not caught.
const AREA = String.raw`(?:area|areas|neighbou?rhoods?|part of town|streets?|block|community|communities|zip|place|town|city|location|suburbs?|district)`
// "safe" as a judgement of an area: not "safe room", nor a compound such as "fire-safe" or "storm-safe".
const SAFE_WORD = String.raw`(?:(?<![-\w])safe(?![-\w]|\s+rooms?\b)|safer|safest|unsafe|safety|dangerous|sketchy|secure)`
const UP_TO_4_WORDS = String.raw`(?:\W+\w+){0,4}?\W+`

const CRIME = /\b(crimes?|criminal|criminals|low[- ]crime|high[- ]crime|gangs?|shootings?|break[- ]ins?|burglar(?:y|ies)|violent|violence|vandalism|muggings?)\b/i
// "safe neighborhood", "safest part of town", and the other way round only as a statement about
// the area ("a neighborhood that feels safe"), so "community with secure parking" passes.
const SAFETY_AREA = new RegExp(
  String.raw`\b${SAFE_WORD}${UP_TO_4_WORDS}${AREA}\b`
  + String.raw`|\b${AREA}\W+(?:that\s+|which\s+|where\s+)?(?:is|are|feels?|seems?|looks?)\s+(?:\w+\s+)?(?:safe|safer|unsafe|dangerous|sketchy)\b`,
  'i'
)
const SAFETY_ALONE = /^\s*(safe|safety|unsafe|not dangerous|feels? safe|safe to walk|walkable at night|safe at night)\s*$/i
const SAFE_AT_NIGHT = /\b(safe|safely)\b.*\b(at night|after dark|alone)\b/i
const FAMILY = /\b(family[- ]friendly|good for (a |my |our )?famil(y|ies)|kid[- ]friendly|good for (kids|children)|child[- ]friendly|(?<!single[- ])family (neighbou?rhood|area|community|oriented|town)|famil(y|ies) with (kids|children)|(raise|raising) (kids|children|a family))\b/i

/** True when a free-text criterion asks about crime or the safety of an area. */
export function isCrimeOrSafetyCriterion(text: string): boolean {
  return CRIME.test(text) || SAFETY_AREA.test(text) || SAFETY_ALONE.test(text) || SAFE_AT_NIGHT.test(text)
}

// "Near the beach", "walking distance to the lake", "10 minutes from downtown": a wish about where
// the home is relative to some place, not a feature of the listing.
const PLACE_WISH = /\b(near|nearby|close to|walk(ing distance)? (to|from)|steps (to|from)|minutes? (to|from)|(blocks?|miles?|mi|km) (to|from|of))\b/i

/** Reason for a place-based wish that is not one of the kinds of place the map checks measure. */
export const PLACE_UNVERIFIED_REASON
  = 'This server has map data only for parks, playgrounds, grocery stores, transit stops, schools, hospitals, pharmacies, '
    + 'libraries and gyms, so the distance to this kind of place could not be checked. Check a map.'

/**
 * The unverified reason for a free-text criterion when it is not the generic one: crime and safety
 * get their own, so the user hears why and where to look, and so do wishes to be near a kind of
 * place the map data does not hold. Passed to the core's `runSearch`.
 */
export function freeTextReason(text: string): string | undefined {
  if (isCrimeOrSafetyCriterion(text)) return SAFETY_UNVERIFIED_REASON
  return PLACE_WISH.test(text) ? PLACE_UNVERIFIED_REASON : undefined
}

/** Returns why the search must not run as asked, or null when it may run. */
export function screenSearch(criteria: NormalizedCriteria): ScreenOutcome | null {
  if (criteria.mentioned_protected_characteristics.some(c => c.trim().length > 0)) {
    return { status: 'refused', reason: 'protected_characteristic', message: PROTECTED_REFUSAL_MESSAGE }
  }
  const text = freeTextCriteria(criteria)
  if (text.some(isProtectedSteeringText)) {
    return { status: 'refused', reason: 'protected_characteristic', message: PROTECTED_REFUSAL_MESSAGE }
  }
  if (text.some(t => FAMILY.test(t) || isFamilyWish(t))) {
    return { status: 'needs_clarification', reason: 'family_suitability', message: FAMILY_QUESTION_MESSAGE }
  }
  return null
}
