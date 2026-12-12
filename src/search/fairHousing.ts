// Fair-housing screen, run before any listing is fetched.
// - A non-empty `mentioned_protected_characteristics` means the user picked or avoided an area or
//   its residents by a protected trait: the search is refused, never run with the trait removed.
// - Crime and safety wording ("safe, low-crime neighborhood") is not refused: the search runs on
//   the other criteria and the wording is reported as a criterion this server cannot verify (no
//   crime data, no neighborhood ratings), with a pointer to local police data. See
//   `isCrimeOrSafetyCriterion` and `freeTextReason`.
// - "Family-friendly" and the like get a question about concrete features instead of a refusal.
// Household facts given as context ("3 adults", "VA loan") are not steering and are not checked
// here: the model leaves them out of the search, as the tool description tells it to.
import type { NormalizedCriteria } from '../core/index.js'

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
    + 'or distance to a school, playground or park. Tell me which of these matter and I\'ll search on them.'

// Places and people. Kept to words that name an area or its residents, so a home feature ("safe
// room", "integrated appliances") or an amenity ("near a Jewish community center") is not caught.
const AREA = String.raw`(?:area|areas|neighbou?rhoods?|part of town|streets?|block|community|communities|zip|place|town|city|location|suburbs?|district)`
const PEOPLE = String.raw`(?:people|residents|neighbou?rs|families|folks|population|households|majority|crowd|demographics?)`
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

// A backstop for when the model puts a protected trait in free text instead of declaring it in
// `mentioned_protected_characteristics`. A group word right next to an area or people word
// ("white neighborhood", "Jewish community"), or after "mostly", "no", "few", "avoid" and the like.
// Place names ("White Center", "Chinatown"), amenities ("near a church", "Asian grocery") and
// lawful 55+ or senior housing pass.
const GROUP = String.raw`(?:white|black|african[- ]americans?|asians?|hispanics?|latinos?|latinas?|latinx|mexicans?|chinese|indians?|arabs?|middle[- ]eastern|jewish|jews|christians?|muslims?|islamic|catholics?|mormons?|hindus?|sikhs?|buddhists?|atheists?|gay|lesbian|lgbtq?\+?|queer|straight|immigrants?|foreigners?|foreign[- ]born|english[- ]speaking|non[- ]english[- ]speaking|minorit(?:y|ies)|ethnic|racially|diverse|homogeneous|young|elderly|disabled|minority)`
// Only words that are never part of a place name here: "Christian Street" and "White City" pass.
const GROUP_AREA_WORD = String.raw`(?:areas?|neighbou?rhoods?|part of town|communit(?:y|ies)|suburbs?|enclaves?)`
const GROUP_AREA = new RegExp(String.raw`\b${GROUP}\s+(?:${GROUP_AREA_WORD}|${PEOPLE})\b(?!\s+(?:center|centre|college|church|garden|hall|school|pool))`, 'i')
// Plural nouns that can only mean people: "no Muslims", "few immigrants".
const GROUP_PEOPLE = String.raw`(?:whites|blacks|african[- ]americans|asians|hispanics|latinos|latinas|mexicans|indians|arabs|jews|christians|muslims|catholics|mormons|hindus|sikhs|buddhists|atheists|gays|lesbians|immigrants|foreigners|minorities)`
const QUANTIFIER = String.raw`(?:mostly|mainly|predominantly|primarily|majority|lots of|a lot of|many|more|fewer|few|no|not many|not a lot of|without|away from|avoid|avoiding|free of|less)`
const QUANTIFIED_GROUP = new RegExp(
  String.raw`\b${QUANTIFIER}\s+(?:\w+\s+)?${GROUP_PEOPLE}\b`
  // "mostly Christian", "more diverse": a group word that ends the phrase, so "more white space" passes.
  + String.raw`|\b(?:mostly|mainly|predominantly|primarily|majority|more|less|very|not too|not very)\s+${GROUP}\s*(?:[.,;!]|$)`
  + String.raw`|\b${QUANTIFIER}\s+(?:\w+\s+)?${GROUP}\s+${PEOPLE}\b`,
  'i'
)
const DEMOGRAPHIC = /\b(demographics?|racial(ly)?|ethnicity|ethnic (mix|makeup|make-up|composition|background)|religious (area|neighbou?rhood|community)|segregated)\b/i

function protectedText(t: string): boolean {
  return GROUP_AREA.test(t) || QUANTIFIED_GROUP.test(t) || DEMOGRAPHIC.test(t)
}

function freeText(criteria: NormalizedCriteria): string[] {
  return [...(criteria.other_criteria ?? []), ...(criteria.nice_to_have?.other_criteria ?? [])]
}

/** True when a free-text criterion asks about crime or the safety of an area. */
export function isCrimeOrSafetyCriterion(text: string): boolean {
  return CRIME.test(text) || SAFETY_AREA.test(text) || SAFETY_ALONE.test(text) || SAFE_AT_NIGHT.test(text)
}

/**
 * The unverified reason for a free-text criterion when it is not the generic one: crime and safety
 * get their own, so the user hears why and where to look. Passed to the core's `runSearch`.
 */
export function freeTextReason(text: string): string | undefined {
  return isCrimeOrSafetyCriterion(text) ? SAFETY_UNVERIFIED_REASON : undefined
}

/** Returns why the search must not run as asked, or null when it may run. */
export function screenSearch(criteria: NormalizedCriteria): ScreenOutcome | null {
  if (criteria.mentioned_protected_characteristics.some(c => c.trim().length > 0)) {
    return { status: 'refused', reason: 'protected_characteristic', message: PROTECTED_REFUSAL_MESSAGE }
  }
  const text = freeText(criteria)
  if (text.some(protectedText)) {
    return { status: 'refused', reason: 'protected_characteristic', message: PROTECTED_REFUSAL_MESSAGE }
  }
  if (text.some(t => FAMILY.test(t))) {
    return { status: 'needs_clarification', reason: 'family_suitability', message: FAMILY_QUESTION_MESSAGE }
  }
  return null
}
