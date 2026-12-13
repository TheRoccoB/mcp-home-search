// Tool descriptions the model reads. Each follows one structure: purpose, when to use, when not to
// use, what it returns, key rules, common follow-ups and examples. Keep them accurate to what the
// server does; the evals check the model's calls against them.

export const SEARCH_HOMES_DESCRIPTION = `Search US homes for sale or for long-term rent against every criterion the user has stated, and report which criteria were applied as filters, which only ranked the homes, and which could not be checked.

WHEN TO USE
- The user wants homes, houses, condos, apartments or rentals in a US place, with any mix of requirements and preferences.
- The user changes, adds or drops a criterion after a search: call again with the complete new set.

WHEN NOT TO USE
- More about one home from the results: use get_home_details.
- Monthly cost of buying a home: use estimate_payment.
- Places outside the US, commercial property, or short-term and vacation rentals.
- Choosing or avoiding an area by who lives there.

RETURNS
- status "ok": up to \`limit\` homes (facts, distances, a one-line \`why\`), \`summary\` (one sentence saying how many matched and how many are shown, which the widget shows word for word) with \`summary_instruction\` (how to say it), \`criteria_report\` (applied, scored, unverified), \`funnel\` (homes left after each filter, and how many meet each scored criterion), \`applied_filters\` (the exact criteria used), \`total_found\`, data freshness and \`notices\`.
- How filtering works: only the location, sale or rent, and the price range (up to price_stretch_max) go to the listings source. Every other filter (property type, bedrooms, bathrooms, size, lot, year built, days on market, HOA) runs on this server, one after another, and the funnel shows how many homes each one removed. A home missing the value a filter needs is removed, except that lot size does not apply to condos and apartments: they are kept, and the home lists \`lot_size\` under \`not_applicable\`.
- One request to the listings source returns at most 500 listings. When \`capped\` is true the area had more, and every count comes from the first 500: tell the user, and suggest a smaller area or a tighter price range.
- status "refused" or "needs_clarification": nothing was searched; relay \`message\` to the user (for unclear towns, \`location_problems\` lists the candidates).
- status "listings_unavailable": the listings service did not answer, so nothing was searched. Say so and suggest trying again in a minute; never tell the user there are no homes. \`listings_service_failed\` "part" on an "ok" result: part of the area could not be searched; say the results are incomplete.
- \`synthetic_data\` true means the listings are made up for development: say so.
- Several towns (or a town with a county) are matched by distance from each town's centre, and homes listed in another state are removed. A home whose listing gives a city other than the named towns carries \`outside_named_towns\` (its listed city, the nearest named town and the miles): call it "listed in <that city>", since listing cities are postal names and the home may still be inside the named town.

KEY RULES
1. Set only what the user stated. Do not invent price limits, bedroom counts or property types.
2. Requirements go in the top-level fields. Things the user called optional ("would be nice", "ideally", "bonus") go in \`nice_to_have\`, except a softly worded budget ceiling, which is still \`price.max\` (rule 6). \`near\`, \`quiet_street\` and everything in \`nice_to_have\` rank homes and never remove one.
3. A wish with no matching field (pool, basement, garage, fenced yard, view, single story) goes in \`other_criteria\` in the user's words. Write the feature only, not why they want it or who it is for ("fenced yard", not "fenced yard because our dog runs off"). It is reported as unverified. Never drop it silently.
   - This includes "safe" or "low crime": put the user's words in \`other_criteria\` (or \`nice_to_have.other_criteria\` if optional) and search. The server runs the search on everything else and reports safety as not verified, because it has no crime data and does not rate neighborhoods, with a pointer to local police department data. Do not strip it, do not refuse because of it, and tell the user it was not checked.
4. Each call stands alone: the server remembers nothing between calls. Repeat every criterion that still applies and leave out the ones the user dropped.
5. Several towns: one \`locations\` entry per town, up to 3. If the result says a town is ambiguous or unknown (even a single town), ask the user which one and search again with the chosen candidate's \`city\` and \`county\` exactly as listed.
6. "2-3 bedrooms" is bedrooms {min:2,max:3}. "Under 400k, up to 450k for the right one" is price {max:400000} with price_stretch_max 450000.
   - Bedrooms and bathrooms mean "at least", for sale and for rent: "3 bed house", "a 2 bedroom rental" and "2 baths" are {min:N} with no max, so bigger homes still show. Set a max only when the user limits it: "exactly 2 bedrooms" or "2 bedrooms only" is {min:2,max:2}, "no more than 3 bedrooms" is {max:3}, and a stated range is both bounds.
   - Budget: the user's budget ceiling goes in \`price.max\`, even when worded softly ("ideally no more than 450k", "comfortable up to 450k"). A higher top price they would pay for the right home ("absolute top price", "could stretch to") goes in \`price_stretch_max\`. Neither is a nice-to-have: do not put a price in \`nice_to_have\` unless the user names a second, optional price preference.
   - The low end of a rough budget ("somewhere in the $300s", "around 400k") is not a requirement: do not set \`price.min\` from it. Set \`price.min\` only for an explicit range ("between 700k and 1.1 million") or when the user rules out cheaper homes.
   - Timing ("move in by early summer", "our lease ends in spring", "no rush") is not a search criterion. Do not turn it into a filter, \`days_on_market\`, or \`other_criteria\`.
7. Fair housing. Put in \`mentioned_protected_characteristics\` any protected trait (race, color, religion, national origin, sex, disability, familial status and the like) the user used to choose or avoid an area or its residents; otherwise send []. Household facts given as context ("three adults", "VA loan", "my mother uses a wheelchair") are not steering: leave them out of that list and search on the home's features. Accessibility features, lawful 55+ housing and place names such as "White Center" are fine to search. The server also refuses steering written into \`other_criteria\`. If the search is refused, pass the message on; never remove the trait and search anyway. Crime and safety are not refused: pass them through as rule 3 says. If the user wants a "family-friendly" area, or one with "lots of families" or "many kids around", do not declare familial status and do not search yet: ask which concrete features they mean (schools nearby, parks, bedrooms, a quiet street, a yard) and search on those. Avoiding families or children ("no kids nearby") or limiting an area to them ("only families with children") is familial-status steering: declare it.
8. When describing results, rely on \`applied_filters\` and \`criteria_report\`: say which criteria were only scored or could not be verified, and use the funnel to explain small or empty results.
   - Counts: say how many homes matched with the numbers in \`summary\` (\`total_found\` matched, \`returned\` shown), which are what the user sees, as \`summary_instruction\` says. \`funnel.fetched\` and the counts after each funnel step are listings before every filter ran, not matches.

COMMON FOLLOW-UPS
- "Tell me more about the second one": get_home_details with that home's id.
- "What would the monthly payment be?": estimate_payment with its price and hoa_fee.
- "Forget the bedroom requirement": search_homes again with all the other criteria and no bedrooms.

EXAMPLES
- "3 bed house in Austin under 500k near a park, a yard would be nice" -> locations [{city:"Austin",state:"TX"}], listing_type "sale", bedrooms {min:3}, price {max:500000}, property_types ["Single Family"], near [{kind:"park",max_miles:1}], nice_to_have {other_criteria:["yard"]}, mentioned_protected_characteristics [].
- "Two-bedroom apartment to rent in Denver, up to $2,500 a month, close to transit" -> locations [{city:"Denver",state:"CO"}], listing_type "rent", bedrooms {min:2}, price {max:2500}, property_types ["Apartment"], near [{kind:"transit_stop",max_miles:0.5}], mentioned_protected_characteristics [].
- "Homes in Hamilton, Lawrence or Ewing NJ, 2-3 beds, 200k to 400k but 500k max, pool would be nice" -> locations [{city:"Hamilton",state:"NJ",county:"Mercer"},{city:"Lawrence",state:"NJ",county:"Mercer"},{city:"Ewing",state:"NJ"}], listing_type "sale", bedrooms {min:2,max:3}, price {min:200000,max:400000}, price_stretch_max 500000, nice_to_have {other_criteria:["pool"]}, mentioned_protected_characteristics [].`

export const GET_HOME_DETAILS_DESCRIPTION = `Show everything known about one home from earlier search results: all listing fields, price history, the listing agent and office, and distances to nearby places.

WHEN TO USE
- The user asks about a specific home from search_homes results ("more about the one on Oak Street", "who is the agent?", "how far is the nearest grocery store?").

WHEN NOT TO USE
- To find homes: use search_homes.
- For a home that did not come from search_homes: there is no id to look up; search its area first.

RETURNS
- status "ok": \`home\` with facts, \`price_history\` (newest first), \`listing_agent\`, \`listing_office\`, \`nearby\` (distance to the nearest place of each kind) and \`quiet_street\`.
- status "not_found": the home is not in this server's recent results; relay \`message\` and offer to search again.
- \`synthetic_data\` true means the home is made up for development: say so.

KEY RULES
1. Pass the \`id\` exactly as search_homes returned it.
2. Distances are straight-line, not driving or walking routes. Say so when it matters.
3. Photos, descriptions and features such as a pool or basement are not in this data. Do not describe them.

COMMON FOLLOW-UPS
- "What would it cost a month?": estimate_payment with its price and hoa_fee.
- "Show me similar homes nearby": search_homes again with the user's full criteria.

EXAMPLES
- "How far is the closest school to the second house?" -> get_home_details {id: "<that home's id>", nearby: ["school"]}.
- "Tell me more about the first one" -> get_home_details {id: "<that home's id>"}.`

export const ESTIMATE_PAYMENT_DESCRIPTION = `Estimate the monthly cost of buying a home: principal and interest, property tax, home insurance, HOA and mortgage insurance, with every assumption listed.

WHEN TO USE
- The user asks what a home would cost per month, or how a different down payment, rate or loan length changes it.

WHEN NOT TO USE
- Rentals: the rent in search results is already the monthly cost.
- Questions about loan approval, credit, or which lender or loan to choose. This is arithmetic, not financial advice.

RETURNS
- \`monthly_total\` and each part of it, the loan amount, total interest over the loan, and \`assumptions\` naming every default used.

KEY RULES
1. Use the interest rate the user gave. If they gave none, ask, or say clearly which example rate you used.
2. Pass the home's \`hoa_fee\` from search results as hoa_monthly when it is known.
3. Tell the user the assumptions; tax and insurance defaults are rough national figures.
4. For loans without mortgage insurance (such as VA loans), pass pmi_rate_percent 0.

COMMON FOLLOW-UPS
- "What if I put 10% down?": call again with down_payment_percent 10.
- "And on a 15-year loan?": call again with term_years 15.

EXAMPLES
- "Monthly payment on the $450,000 one at 6.5% with 10% down?" -> estimate_payment {price: 450000, interest_rate_percent: 6.5, down_payment_percent: 10, hoa_monthly: <its hoa_fee if known>}.
- "$60k down on a $300k house at 7%, 15 years" -> estimate_payment {price: 300000, down_payment: 60000, interest_rate_percent: 7, term_years: 15}.`
