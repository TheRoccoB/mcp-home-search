// Recognizes a search steered by a protected characteristic, so the core can decline it whatever
// path called it. Pure. The search service screens with the same functions before fetching
// anything (src/search/fairHousing.ts), and `runSearch` checks again as a backstop.
import type { NormalizedCriteria } from './normalize.js'

// Words that name residents.
const PEOPLE = String.raw`(?:people|residents|neighbou?rs|families|folks|population|households|majority|crowd|demographics?)`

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

// Familial status: choosing or avoiding an area by whether families or children live there ("no
// families with kids", "few kids on the street", "child-free neighborhood"). A household fact such
// as "3 adults, no kids" names no area or neighbours, so it passes; so do 55+ and senior housing.
const KIDS = String.raw`(?:kids|children|babies|toddlers|teens|teenagers)`
const AROUND = String.raw`(?:in the|on the|around|nearby|next door|in this|living|playing|neighbou?rs|neighbou?rhoods?|areas?|street|block|communit(?:y|ies))`
const FAMILIAL_STATUS = new RegExp(
  String.raw`\b${QUANTIFIER}\s+(?:young\s+|other\s+)?families\b`
  + String.raw`|\b${QUANTIFIER}\s+(?:\w+\s+)?${KIDS}\s+${AROUND}\b`
  + String.raw`|\b(?:child|kid|children|family)[- ]free\s+(?:${GROUP_AREA_WORD}|${PEOPLE}|streets?|blocks?|buildings?)\b`,
  'i'
)

/** True when a free-text criterion picks or avoids an area or its residents by a protected trait. */
export function isProtectedSteeringText(text: string): boolean {
  return GROUP_AREA.test(text) || QUANTIFIED_GROUP.test(text) || DEMOGRAPHIC.test(text) || FAMILIAL_STATUS.test(text)
}

/** Every free-text criterion of a search, required and nice-to-have. */
export function freeTextCriteria(criteria: Pick<NormalizedCriteria, 'other_criteria' | 'nice_to_have'>): string[] {
  return [...(criteria.other_criteria ?? []), ...(criteria.nice_to_have?.other_criteria ?? [])]
}

/**
 * True when the search must be declined for steering: a protected characteristic was mentioned,
 * or a free-text criterion asks for one.
 */
export function isSteeredByProtectedCharacteristic(
  criteria: Pick<NormalizedCriteria, 'mentioned_protected_characteristics' | 'other_criteria' | 'nice_to_have'>
): boolean {
  return criteria.mentioned_protected_characteristics.some(c => c.trim().length > 0)
    || freeTextCriteria(criteria).some(isProtectedSteeringText)
}
