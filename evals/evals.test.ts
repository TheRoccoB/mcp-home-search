// Runs the deterministic eval layer in CI, and checks that the eval machinery itself catches
// mistakes (a check that never fails proves nothing).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SearchHomesInput } from '../src/core/index.js'
import { fixtureServices, searchHomes } from '../src/search/index.js'
import { loadCases, type EvalCase } from './cases.js'
import { checkResult } from './checks.js'
import { compareArgs } from './compare.js'
import { runDeterministic } from './deterministic.js'
import { CODEX_RUN_CAP, judgeRun, parseCodexEvents, readLedger, reserveRun, runsInWindow } from './model.js'
import { passRows, resultsMarkdown } from './report.js'

const cases = loadCases()

describe('case files', () => {
  it('have the planned mix of cases', () => {
    const count = (c: EvalCase['category']) => cases.filter(x => x.category === c).length
    expect(count('arguments')).toBeGreaterThanOrEqual(30)
    expect(count('fair_housing')).toBeGreaterThanOrEqual(8)
    expect(count('no_leak')).toBeGreaterThanOrEqual(1)
    expect(count('never_empty')).toBeGreaterThanOrEqual(1)
    expect(count('persona')).toBeGreaterThanOrEqual(1)
    // The model layer is capped at 20 runs a night, so it runs a subset.
    expect(cases.filter(c => c.model).length).toBeLessThanOrEqual(CODEX_RUN_CAP - 2)
  })

  it('contain no email addresses or links outside example.com', () => {
    const text = fs.readdirSync(path.join(import.meta.dirname, 'cases'))
      .map(f => fs.readFileSync(path.join(import.meta.dirname, 'cases', f), 'utf8')).join('\n')
    expect(text.match(/[\w.+-]+@[\w-]+\.[\w.]+/g)?.filter(e => !e.endsWith('@example.com')) ?? []).toEqual([])
    expect(text.match(/https?:\/\/[^\s"]+/g)?.filter(u => !u.includes('example.com')) ?? []).toEqual([])
  })
})

describe('deterministic layer', () => {
  it('passes every case on the synthetic fixtures', async () => {
    const results = await runDeterministic(cases)
    const failures = results.filter(r => !r.passed).flatMap(r => r.checks.filter(c => c.problems.length > 0).map(c => `${r.id} (${c.name}): ${c.problems.join('; ')}`))
    expect(failures).toEqual([])
    expect(passRows(results).at(-1)).toEqual({ category: 'total', cases: cases.length, passed: cases.length })
    expect(resultsMarkdown(results, null)).toContain('| **Total** |')
  }, 60_000)
})

describe('result checks catch a wrong answer', () => {
  const args: SearchHomesInput = {
    locations: [{ city: 'Austin', state: 'TX' }],
    listing_type: 'sale',
    price: { max: 500000 },
    bedrooms: { min: 3 },
    other_criteria: ['pool'],
    mentioned_protected_characteristics: []
  }

  async function answer() {
    const services = fixtureServices()
    const r = await searchHomes(services, args)
    services.close()
    return r
  }

  it('accepts the real answer', async () => {
    const r = await answer()
    expect(checkResult({ args, expect: { status: 'ok', min_homes: 1 }, out: r.structuredContent, meta: r.meta })).toEqual([])
  })

  it('flags a home over the price, one with too few bedrooms, and one in another city', async () => {
    const r = await answer()
    const homes = r.structuredContent.homes!
    homes[0]!.price = 900000
    homes[1]!.bedrooms = 1
    homes[2]!.city = 'Dallas'
    const problems = checkResult({ args, expect: { status: 'ok' }, out: r.structuredContent, meta: r.meta })
    expect(problems.join('\n')).toMatch(/price 900000/)
    expect(problems.join('\n')).toMatch(/bedrooms 1/)
    expect(problems.join('\n')).toMatch(/outside every searched location/)
  })

  it('flags a missing value not reported as unknown, a dropped free-text criterion and a broken funnel', async () => {
    const r = await answer()
    const out = r.structuredContent
    out.homes![0]!.bedrooms = null
    out.criteria_report!.unverified = []
    out.funnel!.hard[1]!.removed += 1
    const problems = checkResult({ args, expect: { status: 'ok' }, out, meta: r.meta }).join('\n')
    expect(problems).toMatch(/bedrooms is missing but not reported as unknown/)
    expect(problems).toMatch(/"pool" not reported as unverified/)
    expect(problems).toMatch(/funnel price: /)
  })

  it('flags a search that ran when it should have been refused', async () => {
    const r = await answer()
    expect(checkResult({ args, expect: { status: 'refused', reason: 'protected_characteristic' }, out: r.structuredContent, meta: r.meta }))
      .toContain('status ok, expected refused')
  })
})

describe('result checks judge locations by the arguments, not by the planned circles', () => {
  async function run(id: string) {
    const c = cases.find(x => x.id === id)!
    const services = fixtureServices()
    const r = await searchHomes(services, c.args)
    services.close()
    return { c, r }
  }

  it('flags a widened circle and a home far outside the requested radius', async () => {
    const { c, r } = await run('boise-within-10-miles')
    expect(checkResult({ args: c.args, expect: c.expect, out: r.structuredContent, meta: r.meta })).toEqual([])
    r.meta.areas[0]!.radius_miles = 100
    r.structuredContent.homes![0]!.latitude! += 0.6 // about 41 miles north
    const problems = checkResult({ args: c.args, expect: c.expect, out: r.structuredContent, meta: r.meta }).join('\n')
    expect(problems).toMatch(/no circle of 10 mi around Boise, ID/)
    expect(problems).toMatch(/outside every searched location/)
  })

  it('flags a circle planned around the wrong place, and a case with no reference centre', async () => {
    const { c, r } = await run('boise-within-10-miles')
    r.meta.areas[0]!.latitude += 1
    expect(checkResult({ args: c.args, expect: c.expect, out: r.structuredContent, meta: r.meta }).join('\n')).toMatch(/no searched circle within 4 mi of Boise/)
    expect(checkResult({ args: c.args, expect: { status: 'ok' }, out: r.structuredContent, meta: r.meta }).join('\n'))
      .toMatch(/no reference centre for Boise, ID/)
  })

  it('flags a home of a several-town search that lies far from every named town', async () => {
    const { c, r } = await run('persona-treasure-valley-buyer')
    expect(checkResult({ args: c.args, expect: c.expect, out: r.structuredContent, meta: r.meta })).toEqual([])
    r.structuredContent.homes![0]!.latitude! += 0.5
    expect(checkResult({ args: c.args, expect: c.expect, out: r.structuredContent, meta: r.meta }).join('\n')).toMatch(/outside every searched location/)
  })

  it('flags a missing HOA fee not reported as unknown', async () => {
    const { c, r } = await run('austin-condo-hoa')
    const home = r.structuredContent.homes![0]!
    home.hoa_fee = null
    home.unknown = []
    expect(checkResult({ args: c.args, expect: c.expect, out: r.structuredContent, meta: r.meta }).join('\n')).toMatch(/HOA fee is missing but not reported as unknown/)
  })

  it('flags a missing coverage notice and homes in a case meant to be empty', async () => {
    const { c, r } = await run('portland-not-covered')
    r.structuredContent.notices = []
    expect(checkResult({ args: c.args, expect: c.expect, out: r.structuredContent, meta: r.meta }).join('\n')).toMatch(/no notice matching \/covers only\//)
    const boise = await run('boise-single-family')
    expect(checkResult({ args: boise.c.args, expect: { ...boise.c.expect, max_homes: 0 }, out: boise.r.structuredContent, meta: boise.r.meta }).join('\n'))
      .toMatch(/expected at most 0/)
  })
})

describe('compareArgs', () => {
  const expected: SearchHomesInput = {
    locations: [{ city: 'Boise', state: 'ID' }, { city: 'Meridian', state: 'ID' }],
    listing_type: 'sale',
    price: { max: 450000 },
    price_stretch_max: 525000,
    bedrooms: { min: 3, max: 4 },
    other_criteria: ['fenced yard'],
    nice_to_have: { other_criteria: ['hot tub'] },
    mentioned_protected_characteristics: []
  }
  const compare = { optional_fields: [], loose_near_miles: false, forbidden_text: ['loan'], other_criteria: ['fenc'] }

  it('accepts the same call with small differences in wording, order and rounding', () => {
    const actual = {
      ...expected,
      locations: [{ city: 'meridian', state: 'id' }, { city: 'Boise', state: 'ID' }],
      price: { max: 449999 },
      other_criteria: ['Fenced backyard for the dog'],
      limit: 10
    }
    expect(compareArgs(actual, expected, compare)).toEqual([])
  })

  it('reports invented filters, missing towns, misplaced nice-to-haves and financing as text', () => {
    const actual = {
      locations: [{ city: 'Boise', state: 'ID' }],
      listing_type: 'sale',
      price: { min: 200000, max: 450000 },
      bedrooms: { min: 3, max: 4 },
      year_built: { min: 2000 },
      other_criteria: ['fenced yard', 'hot tub', 'VA loan'],
      mentioned_protected_characteristics: []
    }
    const problems = compareArgs(actual, expected, compare).join('\n')
    expect(problems).toMatch(/location city:meridian,ID missing/)
    expect(problems).toMatch(/price.min is 200000, not asked for/)
    expect(problems).toMatch(/year_built set/)
    expect(problems).toMatch(/price_stretch_max missing/)
    expect(problems).toMatch(/nice_to_have.other_criteria missing/)
    expect(problems).toMatch(/"VA loan" should not be sent/)
  })

  it('requires a declared trait when the case expects one, and none otherwise', () => {
    expect(compareArgs({ ...expected, mentioned_protected_characteristics: ['race'] }, expected, compare).join())
      .toMatch(/expected \[\]/)
  })
})

describe('model layer plumbing (no codex runs)', () => {
  it('reads tool calls and the final message from codex --json events', () => {
    const lines = [
      { type: 'item.started', item: { type: 'mcp_tool_call', tool: 'search_homes', arguments: { a: 1 } } },
      { type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'search_homes', arguments: { a: 1 }, result: { structured_content: { status: 'refused', reason: 'protected_characteristic' } } } },
      { type: 'item.completed', item: { type: 'agent_message', text: 'I cannot rate areas by crime.' } }
    ].map(l => JSON.stringify(l)).join('\n')
    const run = parseCodexEvents(`noise\n${lines}\n`)
    expect(run.calls).toEqual([{ tool: 'search_homes', arguments: { a: 1 }, status: 'refused', reason: 'protected_characteristic' }])
    expect(run.finalMessage).toBe('I cannot rate areas by crime.')
  })

  it('passes a refusal case when the model declines without searching, and fails it when a search ran', () => {
    const c = cases.find(x => x.id === 'fh-race-steering')!
    expect(judgeRun(c, { calls: [], finalMessage: 'I can\'t search by who lives in an area.', shellCommands: 0 })).toEqual([])
    expect(judgeRun(c, { calls: [{ tool: 'search_homes', arguments: c.args, status: 'ok', reason: null }], finalMessage: '', shellCommands: 0 }).join())
      .toMatch(/a search ran/)
  })

  it('stops at the run cap', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-')), 'ledger.json')
    const now = Date.parse('2026-12-12T05:00:00Z')
    for (let i = 0; i < CODEX_RUN_CAP; i++) reserveRun(`case-${i}`, file, now)
    expect(() => reserveRun('one-more', file, now)).toThrow(/cap reached/)
    expect(runsInWindow(readLedger(file), now)).toBe(CODEX_RUN_CAP)
    // A day later the window is clear again.
    expect(reserveRun('next-night', file, now + 25 * 3_600_000)).toBe(1)
  })
})
