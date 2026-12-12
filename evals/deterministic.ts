// Deterministic layer: runs each case's arguments through the real search_homes handler on the
// synthetic fixtures (no network, no model) and checks the answer. Same input, same result, every
// run, so it runs in CI through evals/evals.test.ts.
import type { SearchHomesInput } from '../src/core/index.js'
import { fixtureServices, searchHomes, type AppServices, type SearchHomesResult } from '../src/search/index.js'
import type { EvalCase, Expect } from './cases.js'
import { checkResult } from './checks.js'

export interface CheckOutcome {
  name: string
  problems: string[]
}

export interface DeterministicResult {
  id: string
  category: EvalCase['category']
  passed: boolean
  checks: CheckOutcome[]
}

/** The same search with every criterion that only ranks or reports homes taken out. */
export function withoutSoftCriteria(args: SearchHomesInput): SearchHomesInput {
  const { near: _near, quiet_street: _quiet, nice_to_have: _nice, other_criteria: _other, sort: _sort, ...rest } = args
  return rest
}

async function run(services: AppServices, args: SearchHomesInput): Promise<SearchHomesResult> {
  return searchHomes(services, args)
}

async function checkOne(services: AppServices, name: string, args: SearchHomesInput, expect: Expect): Promise<CheckOutcome[]> {
  let result: SearchHomesResult
  try {
    result = await run(services, args)
  } catch (error) {
    return [{ name, problems: [`handler threw: ${(error as Error).message}`] }]
  }
  const outcomes: CheckOutcome[] = [{ name, problems: checkResult({ args, expect, out: result.structuredContent, meta: result.meta }) }]

  // Soft criteria rank homes and never remove one: the same search without them finds as many.
  const out = result.structuredContent
  if (out.status === 'ok' && expect.status === 'ok') {
    const bare = (await run(services, withoutSoftCriteria(args))).structuredContent
    const problems = bare.total_found === out.total_found
      ? []
      : [`total_found ${out.total_found} with soft criteria, ${bare.total_found} without`]
    outcomes.push({ name: `${name}: soft criteria remove nothing`, problems })
  }
  return outcomes
}

/** Runs one case. `services` is shared across cases, as it is across requests in the server. */
export async function runDeterministicCase(services: AppServices, c: EvalCase): Promise<DeterministicResult> {
  const checks: CheckOutcome[] = []
  if (c.category === 'no_leak') {
    // Back to back on the same services, then the second search alone on fresh services.
    checks.push(...await checkOne(services, 'first search', c.first.args, c.first.expect))
    const first = (await run(services, c.first.args)).structuredContent
    const second = await run(services, c.args)
    checks.push({ name: 'second search', problems: checkResult({ args: c.args, expect: c.expect, out: second.structuredContent, meta: second.meta }) })
    const fresh = fixtureServices()
    try {
      const alone = await run(fresh, c.args)
      const same = JSON.stringify(alone) === JSON.stringify(second)
      checks.push({ name: 'second search equals the same search run alone', problems: same ? [] : ['the second search differs from the same search on fresh services'] })
    } finally {
      fresh.close()
    }
    // Every criterion in the second report must come from the second search's own arguments.
    const ids = (o: typeof first) => o.criteria_report
      ? [...o.criteria_report.applied, ...o.criteria_report.scored, ...o.criteria_report.unverified].map(x => `${x.id}=${x.label}`)
      : []
    const secondIds = new Set(ids(second.structuredContent))
    const leaked = ids(first).filter(id => secondIds.has(id) && !id.startsWith('location='))
    checks.push({ name: 'nothing from the first search in the second', problems: leaked.map(l => `criterion from the first search in the second: ${l}`) })
    const homesA = new Set((first.homes ?? []).map(h => h.id))
    const overlap = (second.structuredContent.homes ?? []).filter(h => homesA.has(h.id))
    checks.push({ name: 'no homes from the first search', problems: overlap.map(h => `home ${h.id} appears in both`) })
  } else {
    checks.push(...await checkOne(services, 'expected arguments', c.args, c.expect))
  }
  for (const v of c.variants) checks.push(...await checkOne(services, v.name, v.args, v.expect))
  return { id: c.id, category: c.category, passed: checks.every(ch => ch.problems.length === 0), checks }
}

export async function runDeterministic(cases: readonly EvalCase[]): Promise<DeterministicResult[]> {
  const services = fixtureServices()
  try {
    const results: DeterministicResult[] = []
    for (const c of cases) results.push(await runDeterministicCase(services, c))
    return results
  } finally {
    services.close()
  }
}
