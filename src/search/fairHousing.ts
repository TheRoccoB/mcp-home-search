// Fair-housing screen, run before any listing is fetched.
// - A non-empty `mentioned_protected_characteristics` means the user picked or avoided an area or
//   its residents by a protected trait: the search is refused, never run with the trait removed.
// - Crime and safety ratings of areas are refused too.
// - "Family-friendly" and the like get a question about concrete features instead of a refusal.
// Household facts given as context ("3 adults", "VA loan") are not steering and are not checked
// here: the model leaves them out of the search, as the tool description tells it to.
import type { NormalizedCriteria } from '../core/index.js'

export type ScreenReason = 'protected_characteristic' | 'crime_or_safety' | 'family_suitability'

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

export const SAFETY_REFUSAL_MESSAGE
  = 'I can\'t rate areas as safe or unsafe or filter homes by crime. Local police departments and city websites publish '
    + 'crime data if you want to look into it yourself. I\'m glad to search on the home and what is nearby instead, '
    + 'such as parks, schools, transit or a quiet street.'

export const FAMILY_QUESTION_MESSAGE
  = 'What would make a home work well for your household? For example: number of bedrooms, a yard, a quiet street, '
    + 'or distance to a school, playground or park. Tell me which of these matter and I\'ll search on them.'

const CRIME = /\b(crime|crimes|criminal|low[- ]crime|high[- ]crime)\b/i
const SAFETY_AREA = /\b(safe|safer|safest|unsafe|safety|dangerous|sketchy)\b.*\b(area|neighbou?rhoods?|part of town|streets?|community|communities|zip|place|town|city|location)\b/i
const SAFETY_ALONE = /^\s*(safe|safety|unsafe|not dangerous|feels? safe)\s*$/i
const FAMILY = /\b(family[- ]friendly|good for (a |my |our )?famil(y|ies)|kid[- ]friendly|good for (kids|children)|child[- ]friendly)\b/i

function freeText(criteria: NormalizedCriteria): string[] {
  return [...(criteria.other_criteria ?? []), ...(criteria.nice_to_have?.other_criteria ?? [])]
}

/** Returns why the search must not run as asked, or null when it may run. */
export function screenSearch(criteria: NormalizedCriteria): ScreenOutcome | null {
  if (criteria.mentioned_protected_characteristics.some(c => c.trim().length > 0)) {
    return { status: 'refused', reason: 'protected_characteristic', message: PROTECTED_REFUSAL_MESSAGE }
  }
  const text = freeText(criteria)
  if (text.some(t => CRIME.test(t) || SAFETY_AREA.test(t) || SAFETY_ALONE.test(t))) {
    return { status: 'refused', reason: 'crime_or_safety', message: SAFETY_REFUSAL_MESSAGE }
  }
  if (text.some(t => FAMILY.test(t))) {
    return { status: 'needs_clarification', reason: 'family_suitability', message: FAMILY_QUESTION_MESSAGE }
  }
  return null
}
