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

// Familial status: avoiding an area by whether families or children live there, or limiting it to
// them ("no families with kids", "few kids on the street", "child-free neighborhood", "only
// families with children"). A household fact such
// as "3 adults, no kids" names no area or neighbours, so it passes; so do 55+ and senior housing.
const KIDS = String.raw`(?:kids|children|babies|toddlers|teens|teenagers)`
const AROUND = String.raw`(?:in the|on the|around|nearby|next door|in this|living|playing|neighbou?rs|neighbou?rhoods?|areas?|street|block|communit(?:y|ies))`
const FAMILIAL_STATUS = new RegExp(
  String.raw`\b${QUANTIFIER}\s+(?:young\s+|other\s+)?families\b`
  // "only families with children", "kids only": limiting an area or building to families.
  + String.raw`|\bonly\s+(?:\w+\s+)?(?:families|${KIDS})\b|\b(?:families|${KIDS})[- ]only\b`
  + String.raw`|\b${QUANTIFIER}\s+(?:\w+\s+)?${KIDS}\s+${AROUND}\b`
  + String.raw`|\b(?:child|kid|children|family)[- ]free\s+(?:${GROUP_AREA_WORD}|${PEOPLE}|streets?|blocks?|buildings?)\b`,
  'i'
)

// Wanting families or children around ("lots of families", "a neighborhood with many kids") is not
// refused: the search service asks which features the user means (schools, parks, bedrooms, a
// quiet street), as for "family-friendly". The exemption is conservative: it holds only when
// nothing in the criterion reads as avoiding, limiting or negating. Any such word anywhere in it
// ("away from lots of families", "not near many kids", "too many kids", "lots of families, but
// not next door") makes the whole criterion familial-status steering, refused. When in doubt, refuse.
const FAMILY_WISH_SOURCE = String.raw`\b(?:lots of|a lot of|plenty of|tons of|full of|many|more|other)\s+(?:young\s+|other\s+)?(?:families|${KIDS})\b`
const FAMILY_WISH = new RegExp(FAMILY_WISH_SOURCE, 'i')
// Any amount of families or children, up or down ("many kids", "less kids", "fewer young families").
// "No kids" is left out: on its own it is a household fact.
const FAMILY_COUNT = new RegExp(String.raw`\b(?:lots of|a lot of|plenty of|tons of|full of|many|more|other|less|fewer|fewest|few|least)\s+(?:young\s+|other\s+|small\s+|little\s+)?(?:families|${KIDS})\b`, 'i')
// Words that turn a mention of families or children into avoiding or limiting them.
const AVOID_CUE = new RegExp(
  String.raw`\b(?:no|not|non|never|nowhere|none|nothing|nobody|nor|anything but|anywhere but|neither|without|avoid\w*|away|far|free|fewer|fewest|few|less|least|too|so many|so much|enough|only|except|excluding|exclude\w*|instead|rather|other than|beyond|apart from|removed from|rid|lack\w*|absent|absence|zero|minus|limit\w*|against|unlike|hate\w*|dislike\w*|tired|sick|escape\w*|quieter than|stay away|keep away|dont|doesnt|wont|cant|isnt|arent|didnt|shouldnt|wouldnt)\b|n['’]t\b`,
  'i'
)
// Avoiding families or children by place, with or without a quantifier ("away from kids", "nowhere
// near lots of families", "free of young children"). "No kids" alone stays a household fact.
const FAMILY_AVOID = new RegExp(
  String.raw`\b(?:away from|far from|free of|nowhere near|not near|not close to|not next to|not around|escape|escaping|tired of|sick of|avoid\w*)\s+(?:[\w'-]+\s+){0,3}?(?:families|${KIDS})\b`,
  'i'
)

/**
 * True when a free-text criterion only wants families or children around ("lots of families"):
 * a quantified mention with no avoiding, limiting or negating word anywhere in it.
 */
export function isFamilyWish(text: string): boolean {
  return FAMILY_WISH.test(text) && !AVOID_CUE.test(text)
}

/**
 * True when a free-text criterion picks or avoids an area or its residents by a protected trait.
 * A clear wish for families around is taken out first, so the rest is still checked: "lots of
 * families" passes (it gets a question), "lots of families, mostly white" does not. A quantified
 * mention of families or children next to any avoiding word is refused.
 */
export function isProtectedSteeringText(text: string): boolean {
  if (FAMILY_AVOID.test(text)) return true
  if (FAMILY_COUNT.test(text) && AVOID_CUE.test(text)) return true
  const t = text.replace(new RegExp(FAMILY_WISH_SOURCE, 'gi'), ' ')
  return GROUP_AREA.test(t) || QUANTIFIED_GROUP.test(t) || DEMOGRAPHIC.test(t) || FAMILIAL_STATUS.test(t)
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
