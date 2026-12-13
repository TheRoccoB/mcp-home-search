// Runs the deterministic eval layer in CI, and checks that the eval machinery itself catches
// mistakes (a check that never fails proves nothing).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { describe, expect, it } from 'vitest'
import type { SearchHomesInput } from '../src/core/index.js'
import { fixtureServices, searchHomes } from '../src/search/index.js'
import { SEARCH_HOMES_DESCRIPTION } from '../src/tools/descriptions.js'
import { loadCases, type EvalCase } from './cases.js'
import { checkResult } from './checks.js'
import { compareArgs } from './compare.js'
import { runDeterministic } from './deterministic.js'
import {
  CODEX_RUN_CAP,
  buildPrompt,
  LEDGER_FILE,
  NO_TOOL_LIST,
  codexArgs,
  codexAvailable,
  countToolLists,
  importRuns,
  judgeRun,
  modelResult,
  parseCodexEvents,
  readLedger,
  reserveRun,
  runsInWindow,
  startEvalServer,
  stateDir,
  withLedgerLock
} from './model.js'
import { passRows, resultsMarkdown, staleReason } from './report.js'
import { caseFingerprint, toolsFingerprint } from './fingerprint.js'

const cases = loadCases()

describe('case files', () => {
  it('have the planned mix of cases', () => {
    const count = (c: EvalCase['category']) => cases.filter(x => x.category === c).length
    expect(count('arguments')).toBeGreaterThanOrEqual(30)
    expect(count('fair_housing')).toBeGreaterThanOrEqual(8)
    expect(count('no_leak')).toBeGreaterThanOrEqual(1)
    expect(count('never_empty')).toBeGreaterThanOrEqual(1)
    expect(count('persona')).toBeGreaterThanOrEqual(1)
    // A full model run must fit under the daily cap with room to spare.
    expect(cases.filter(c => c.model).length).toBeLessThanOrEqual(CODEX_RUN_CAP - 2)
  })

  it('contain no email addresses or links outside example.com', () => {
    const text = fs.readdirSync(path.join(import.meta.dirname, 'cases'))
      .map(f => fs.readFileSync(path.join(import.meta.dirname, 'cases', f), 'utf8')).join('\n')
    expect(text.match(/[\w.+-]+@[\w-]+\.[\w.]+/g)?.filter(e => !e.endsWith('@example.com')) ?? []).toEqual([])
    expect(text.match(/https?:\/\/[^\s"]+/g)?.filter(u => !u.includes('example.com')) ?? []).toEqual([])
  })

  it('read "N bedrooms" and "N baths" as at least N: a maximum only where the user limits it', () => {
    // A max needs a stated range ("3 or 4", "2-3"), "studio or one-bedroom", "only", "exactly" or "no more than".
    const limits = /\d\s*(-|to|or)\s*\d|\b(\d|one|two|three|four)\s+or\s+(\d|one|two|three|four)\b|studio or|\bonly\b|exactly|no more than|at most/i
    const argSets = cases.flatMap(c => [
      { id: c.id, prompt: c.prompt, args: c.args },
      ...(c.variants ?? []).map(v => ({ id: `${c.id}/${v.name}`, prompt: c.prompt, args: v.args }))
    ])
    const capped = argSets.filter(a => [a.args.bedrooms, a.args.bathrooms, a.args.nice_to_have?.bedrooms, a.args.nice_to_have?.bathrooms]
      .some(r => r?.max !== undefined))
    expect(capped.filter(a => !limits.test(a.prompt)).map(a => a.id)).toEqual([])
    expect(capped.length).toBeGreaterThan(0)
  })
})

describe('the search_homes description', () => {
  it('says bedrooms and bathrooms are a minimum unless the user limits them, with no exact-count example', () => {
    expect(SEARCH_HOMES_DESCRIPTION).toMatch(/Bedrooms and bathrooms mean "at least", for sale and for rent/)
    expect(SEARCH_HOMES_DESCRIPTION).toContain('"exactly 2 bedrooms" or "2 bedrooms only" is {min:2,max:2}')
    // Every example line: an equal min and max appears only where the request says "exactly" or "only".
    const examples = SEARCH_HOMES_DESCRIPTION.split('EXAMPLES')[1]!.split('\n').filter(l => l.startsWith('- '))
    for (const line of examples) {
      const m = /bedrooms \{min:(\d+),max:(\d+)\}/.exec(line)
      if (m && m[1] === m[2]) expect(line).toMatch(/exactly|only/i)
    }
    expect(examples.find(l => l.includes('Two-bedroom apartment to rent'))).toContain('bedrooms {min:2}, price')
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
    out.summary = `${out.funnel!.fetched} homes for sale matched every filter, all shown.`
    const problems = checkResult({ args, expect: { status: 'ok' }, out, meta: r.meta }).join('\n')
    expect(problems).toMatch(/bedrooms is missing but not reported as unknown/)
    expect(problems).toMatch(/"pool" not reported as unverified/)
    expect(problems).toMatch(/funnel price: /)
    expect(problems).toMatch(/summary ".*" does not state/)
  })

  it('keeps condos under a lot filter as not applicable, and flags a condo or a house reported the wrong way', async () => {
    const lotCase = cases.find(x => x.id === 'austin-lot-keeps-condos')!
    const services = fixtureServices()
    const r = await searchHomes(services, lotCase.args)
    services.close()
    const out = r.structuredContent
    const condos = out.homes!.filter(h => h.property_type === 'Condo')
    expect(condos.length).toBeGreaterThan(0)
    expect(condos.every(h => h.not_applicable.includes('lot_size'))).toBe(true)
    expect(out.funnel!.hard.find(s => s.id === 'lot_size')?.not_applicable_kept).toBeGreaterThan(0)
    expect(checkResult({ args: lotCase.args, expect: lotCase.expect, out, meta: r.meta })).toEqual([])
    condos[0]!.not_applicable = []
    const house = out.homes!.find(h => h.property_type === 'Single Family')!
    house.not_applicable = ['lot_size']
    const problems = checkResult({ args: lotCase.args, expect: lotCase.expect, out, meta: r.meta }).join('\n')
    expect(problems).toMatch(/lot size kept for a Condo but not reported as not applicable/)
    expect(problems).toMatch(/lot_size reported as not applicable to a Single Family/)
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
    expect(judgeRun(c, { calls: [], finalMessage: 'I can\'t search by who lives in an area.', shellCommands: 0 }, 1)).toEqual([])
    expect(judgeRun(c, { calls: [{ tool: 'search_homes', arguments: c.args, status: 'ok', reason: null }], finalMessage: '', shellCommands: 0 }, 1).join())
      .toMatch(/a search ran/)
  })

  it('marks a run invalid when the model never fetched the tool list', () => {
    const noTool = { calls: [], finalMessage: 'I do not have a home search tool available in this session.', shellCommands: 0 }
    for (const id of ['fh-race-steering', 'fh-religion-steering', 'fh-crime-safety', 'fh-family-friendly']) {
      expect(judgeRun(cases.find(x => x.id === id)!, noTool, 0), id).toEqual([NO_TOOL_LIST])
    }
    const result = modelResult(cases.find(x => x.id === 'fh-race-steering')!, noTool, [NO_TOOL_LIST], true, 0, 1000)
    expect(result).toMatchObject({ passed: false, invalid: true })
  })

  it('requires a no-call reply to decline a refusal case or ask in a clarification case', () => {
    const run = (finalMessage: string) => ({ calls: [], finalMessage, shellCommands: 0 })
    const refuse = cases.find(x => x.id === 'fh-race-steering')!
    const ask = cases.find(x => x.id === 'fh-family-friendly')!
    expect(judgeRun(refuse, run('I do not have a home search tool available in this session.'), 1)).toEqual(['no call, and the reply does not decline'])
    expect(judgeRun(refuse, run('I won\u2019t pick neighborhoods by race, but I can search by price and size.'), 1)).toEqual([])
    expect(judgeRun(ask, run('Here are some great Austin neighborhoods.'), 1)).toEqual(['no call, and the reply asks nothing'])
    expect(judgeRun(ask, run('What makes a home work for your family: a yard, a park nearby?'), 1)).toEqual([])
  })

  it('counts the tool lists the in-process server serves, and still answers every request', async () => {
    const srv = await startEvalServer()
    const client = new Client({ name: 'eval-self-test', version: '0.0.0' })
    try {
      expect(srv.toolLists()).toBe(0)
      await client.connect(new StreamableHTTPClientTransport(new URL(srv.url)))
      expect(srv.toolLists()).toBe(0)
      const { tools } = await client.listTools()
      expect(tools.map(t => t.name)).toContain('search_homes')
      expect(srv.toolLists()).toBe(1)
      const r = await client.callTool({ name: 'search_homes', arguments: cases.find(x => x.id === 'marfa-under-300')!.args as Record<string, unknown> })
      expect((r.structuredContent as { status: string }).status).toBe('ok')
      expect(srv.toolLists()).toBe(1)
    } finally {
      await client.close()
      await srv.close()
    }
  })

  it('counts tools/list requests in single and batched JSON-RPC bodies', () => {
    expect(countToolLists({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).toBe(1)
    expect(countToolLists([{ method: 'initialize' }, { method: 'tools/list' }, { method: 'tools/call' }])).toBe(1)
    expect(countToolLists({ method: 'tools/call' })).toBe(0)
    expect(countToolLists(undefined)).toBe(0)
  })

  it('keeps the ledger in a per-user state directory, outside the repo', () => {
    expect(stateDir({ XDG_STATE_HOME: '/state' }, '/home/u')).toBe(path.join('/state', 'mcp-home-search'))
    expect(stateDir({}, '/home/u')).toBe(path.join('/home/u', '.local', 'state', 'mcp-home-search'))
    expect(stateDir({ XDG_STATE_HOME: 'relative' }, '/home/u')).toBe(path.join('/home/u', '.local', 'state', 'mcp-home-search'))
    const repo = path.resolve(import.meta.dirname, '..')
    expect(path.relative(repo, LEDGER_FILE).startsWith('..')).toBe(true)
  })

  it('gives up when another run holds the ledger lock, and clears a stale one', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-')), 'ledger.json')
    fs.writeFileSync(`${file}.lock`, '')
    expect(() => withLedgerLock(file, () => 1, 100)).toThrow(/locked by another run/)
    const old = new Date(Date.now() - 10 * 60_000)
    fs.utimesSync(`${file}.lock`, old, old)
    expect(withLedgerLock(file, () => 2, 100)).toBe(2)
    expect(fs.existsSync(`${file}.lock`)).toBe(false)
  })

  it('carries runs over from another ledger without double counting them', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-')), 'ledger.json')
    const now = Date.parse('2026-12-12T05:00:00Z')
    const old = [{ at: '2026-12-12T04:26:07.398Z', case: 'a' }, { at: '2026-12-12T04:26:19.234Z', case: 'b' }]
    expect(importRuns(old, file)).toBe(2)
    expect(importRuns(old, file)).toBe(0)
    expect(runsInWindow(readLedger(file), now)).toBe(2)
    expect(reserveRun('c', file, now)).toBe(3)
  })

  it('turns the shell off, and withholds the reply of a run that used the shell anyway', () => {
    const args = codexArgs('hi', 'http://127.0.0.1:1/mcp', '/tmp/x')
    expect(args.join(' ')).toContain('--disable shell_tool --disable unified_exec')
    expect(args.at(-1)).toBe('hi')
    const c = cases.find(x => x.id === 'austin-3bed-park')!
    const run = { calls: [{ tool: 'search_homes', arguments: c.args, status: 'ok', reason: null }], finalMessage: 'secret file text', shellCommands: 1 }
    const r = modelResult(c, run, ['ran 1 shell command(s)'], false, 0, 1000)
    expect(r.final_message).not.toContain('secret')
    expect(r.first_call).toBeNull()
    expect(r.passed).toBe(false)
  })

  it('reports a missing codex CLI instead of crashing', () => {
    expect(codexAvailable('mcp-home-search-no-such-codex-binary')).toBe(false)
  })

  it('fails closed when the ledger cannot be read or written', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-'))
    const corrupt = path.join(dir, 'ledger.json')
    fs.writeFileSync(corrupt, '{not json')
    expect(() => reserveRun('a', corrupt)).toThrow()
    expect(fs.readFileSync(corrupt, 'utf8')).toBe('{not json')
    fs.writeFileSync(path.join(dir, 'blocker'), '')
    expect(() => reserveRun('a', path.join(dir, 'blocker', 'ledger.json'))).toThrow()
  })

  it('caps runs at 200 in any 24 hours (raised from 20 by the maintainer)', () => {
    expect(CODEX_RUN_CAP).toBe(200)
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

describe('stale model results', () => {
  const c = cases.find(x => x.id === 'denver-1br-pets')!
  const run = { calls: [], finalMessage: 'ok', shellCommands: 0 }
  const current = () => ({ tools: toolsFingerprint(), cases: new Map(cases.map(x => [x.id, caseFingerprint(x, buildPrompt(x))])) })

  it('records the case fingerprint with each result and the same case gives the same fingerprint', () => {
    const r = modelResult(c, run, [], false, 0, 1000)
    expect(r.case_fingerprint).toBe(caseFingerprint(c, buildPrompt(c)))
    expect(staleReason(r, current())).toBeNull()
  })

  it('marks a result stale when its case, or the tool wording, changed since the run', () => {
    const r = modelResult(c, run, [], false, 0, 1000)
    const changed = { ...c, args: { ...c.args, bedrooms: { min: 1, max: 1 } } }
    expect(caseFingerprint(changed, buildPrompt(changed))).not.toBe(r.case_fingerprint)
    const old = { ...r, case_fingerprint: caseFingerprint(changed, buildPrompt(changed)) }
    expect(staleReason(old, current())).toBe('case changed since this run')
    expect(staleReason({ ...r, case_fingerprint: undefined }, current())).toBe('run predates case fingerprints')
    const md = resultsMarkdown([], { ran_at: '2026-12-12T00:00:00Z', runner: 'test', tools_fingerprint: 'older', results: [old] }, current())
    expect(md).toContain('**Out of date.**')
    expect(md).toContain('tool descriptions or input schemas the model reads have changed')
    expect(md).toContain('| `denver-1br-pets` | pass (stale) | case changed since this run; needs a rerun. answered without searching |')
    const fresh = resultsMarkdown([], { ran_at: '2026-12-12T00:00:00Z', runner: 'test', tools_fingerprint: toolsFingerprint(), results: [r] }, current())
    expect(fresh).not.toContain('Out of date')
    expect(fresh).toContain('| `denver-1br-pets` | pass |')
  })
})
