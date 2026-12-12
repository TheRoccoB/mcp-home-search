import { describe, expect, it } from 'vitest'
import { loadConfig } from '../../../src/config.js'
import { ENRICHMENT_UNAVAILABLE, createOverpassClient, enrichHomes } from '../../../src/enrich/index.js'
import { overpassJson, testClient } from '../../helpers/overpassReplay.js'
import { at, road } from './synthetic.js'

const HOMES = [{ id: 'a', ...at(0), address: '1 Oak St' }]

describe('enrichHomes', () => {
  it('with Overpass turned off (as in tests), every criterion is unverified and nothing is fetched', async () => {
    const config = loadConfig()
    expect(config.overpass.enabled).toBe(false)
    const client = createOverpassClient(config.overpass)
    const report = await enrichHomes(client, HOMES, { near: [{ kind: 'park', maxMiles: 1 }], quietStreet: true })
    expect(report.near[0]).toMatchObject({ status: 'unverified', reason: ENRICHMENT_UNAVAILABLE })
    expect(report.near[0]!.detail).toMatch(/disabled/)
    expect(report.quietStreet).toMatchObject({ status: 'unverified', reason: ENRICHMENT_UNAVAILABLE })
    expect(client.stats.requests).toBe(0)
  })

  it('measures each kind once, at the largest distance asked', async () => {
    let calls = 0
    const client = testClient({ fetch: async () => (calls++, new Response(overpassJson([]))) })
    const report = await enrichHomes(client, HOMES, {
      near: [{ kind: 'park', maxMiles: 0.5 }, { kind: 'park', maxMiles: 2 }, { kind: 'school', maxMiles: 1 }]
    })
    expect(report.near.map(r => [r.kind, r.maxMiles])).toEqual([['park', 2], ['school', 1]])
    expect(report.quietStreet).toBeUndefined()
    expect(report.queries).toBe(2)
    expect(calls).toBe(2)
  })

  it('keeps going when one criterion fails: the others are still measured', async () => {
    let n = 0
    const client = testClient({
      cooldownMs: 0,
      fetch: async () => {
        n++
        if (n === 1) return new Response('busy', { status: 504 })
        return new Response(overpassJson([road(1, 'residential', 'Oak Street', 20)]))
      }
    })
    const report = await enrichHomes(client, HOMES, { near: [{ kind: 'grocery', maxMiles: 1 }], quietStreet: true })
    expect(report.near[0]).toMatchObject({ status: 'unverified', reason: ENRICHMENT_UNAVAILABLE })
    expect(report.quietStreet).toMatchObject({ status: 'measured', matching: 1 })
  })
})
