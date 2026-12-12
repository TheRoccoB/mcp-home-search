import { statSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_GAZETTEER_PATH,
  Gazetteer,
  getGazetteer,
  parseGazetteerTsv,
  parseTownQuery,
  resolveTown
} from '../../src/places/index.js'

// These tests read the bundled Census data file from disk; nothing touches the network.

describe('bundled gazetteer data', () => {
  it('is small enough for the repo and loads tens of thousands of towns', () => {
    expect(statSync(DEFAULT_GAZETTEER_PATH).size).toBeLessThan(5 * 1024 * 1024)
    const gaz = getGazetteer()
    expect(gaz.places.length).toBeGreaterThan(40_000)
    expect(new Set(gaz.places.map(p => p.id)).size).toBe(gaz.places.length)
    for (const p of gaz.places) {
      expect(p.lat).toBeGreaterThan(-15)
      expect(p.lat).toBeLessThan(72)
      expect(p.lon).toBeLessThan(180)
      expect(p.counties.length).toBeGreaterThan(0)
    }
  })

  it('covers every state, DC and Puerto Rico', () => {
    const states = new Set(getGazetteer().places.map(p => p.state))
    expect(states.size).toBe(52)
  })
})

describe('parseTownQuery', () => {
  it.each([
    ['Hamilton, NJ', { name: 'Hamilton', state: 'NJ' }],
    ['Hamilton NJ', { name: 'Hamilton', state: 'NJ' }],
    ['hamilton, new jersey', { name: 'hamilton', state: 'NJ' }],
    ['Hamilton New Jersey', { name: 'Hamilton', state: 'NJ' }],
    ['Salt Lake City Utah', { name: 'Salt Lake City', state: 'UT' }],
    ['Hamilton, Mercer County, NJ', { name: 'Hamilton', state: 'NJ', county: 'Mercer County' }]
  ])('parses %s', (input, expected) => {
    expect(parseTownQuery(input)).toEqual(expected)
  })

  it.each(['', 'Hamilton', 'Hamilton, Narnia', 'A, B, C, NJ'])('rejects %j', (input) => {
    expect(parseTownQuery(input)).toHaveProperty('error')
  })
})

describe('resolveTown', () => {
  it('returns both Hamiltons in New Jersey, with their counties', () => {
    const r = resolveTown('Hamilton, NJ')
    expect(r.status).toBe('ambiguous')
    if (r.status !== 'ambiguous') return
    expect(r.candidates.length).toBeGreaterThan(1)
    const counties = r.candidates.flatMap(c => c.counties)
    expect(counties).toEqual(expect.arrayContaining(['Mercer County', 'Atlantic County']))
    expect(r.candidates.every(c => c.label.includes('County'))).toBe(true)
    expect(r.message).toMatch(/county/i)
  })

  it('picks one Hamilton when the county is given, in any spelling', () => {
    for (const input of [
      'Hamilton, Mercer County, NJ',
      'Hamilton Township, Mercer, New Jersey',
      { name: 'Hamilton', state: 'nj', county: 'mercer' }
    ]) {
      const r = resolveTown(input)
      expect(r.status).toBe('found')
      if (r.status !== 'found') continue
      expect(r.place.counties).toEqual(['Mercer County'])
      expect(r.place.lat).toBeCloseTo(40.21, 1)
      expect(r.place.lon).toBeCloseTo(-74.68, 1)
    }
  })

  it('lists the towns of that name when the county does not match', () => {
    const r = resolveTown('Hamilton, Bergen County, NJ')
    expect(r.status).toBe('ambiguous')
  })

  it.each([
    ['Austin, TX', 30.3, -97.75],
    ['Seattle, WA', 47.6, -122.35],
    ['Boise, ID', 43.6, -116.23],
    ['Marfa, TX', 30.31, -104.03],
    ['Denver, CO', 39.76, -104.88],
    ['Nashville, TN', 36.17, -86.78],
    ['Ventura, CA', 34.27, -119.25],
    ['Ewing, NJ', 40.26, -74.8]
  ])('finds %s', (input, lat, lon) => {
    const r = resolveTown(input)
    expect(r.status).toBe('found')
    if (r.status !== 'found') return
    expect(r.place.lat).toBeCloseTo(lat, 0)
    expect(r.place.lon).toBeCloseTo(lon, 0)
  })

  it('normalizes Saint and St.', () => {
    const a = resolveTown('St. Louis, MO')
    const b = resolveTown('Saint Louis, Missouri')
    expect(a.status).toBe('found')
    expect(b.status).toBe('found')
    if (a.status === 'found' && b.status === 'found') expect(a.place.id).toBe(b.place.id)
  })

  it('prefers the one city over townships of the same name, and lists them', () => {
    const r = resolveTown('Springfield, OH')
    expect(r.status).toBe('found')
    if (r.status !== 'found') return
    expect(r.place.type).toBe('city')
    expect(r.place.counties).toContain('Clark County')
    expect(r.alternatives.length).toBeGreaterThan(0)
    expect(r.alternatives.every(a => a.type === 'township' || a.type === 'CDP')).toBe(true)
  })

  it('suggests close spellings, and the same name in other states', () => {
    const typo = resolveTown('Hamiltn, NJ')
    expect(typo.status).toBe('not_found')
    if (typo.status === 'not_found') expect(typo.suggestions.map(s => s.name)).toContain('Hamilton')

    const wrongState = resolveTown('Marfa, NM')
    expect(wrongState.status).toBe('not_found')
    if (wrongState.status === 'not_found') {
      expect(wrongState.suggestions.map(s => `${s.name}, ${s.state}`)).toContain('Marfa, TX')
    }
  })

  it('rejects input without a valid state', () => {
    expect(resolveTown('Hamilton').status).toBe('invalid')
    expect(resolveTown({ name: 'Hamilton', state: 'XX' }).status).toBe('invalid')
    expect(resolveTown({ name: '  ', state: 'NJ' }).status).toBe('invalid')
  })
})

describe('Gazetteer with synthetic data', () => {
  const header = 'name\tstate\tcounties\ttype\tlat\tlon\tland_sqmi\tkind\taliases'

  it('indexes aliases and gives duplicate keys distinct ids', () => {
    const gaz = new Gazetteer(parseGazetteerTsv([
      header,
      'Exampleton (Sample)\tVT\tTest County\tcity\t44.1\t-72.1\t5.0\tplace\tExampleton;Sample',
      'Twin\tVT\tTest County\ttown\t44.2\t-72.2\t30\tcousub\t',
      'Twin\tVT\tTest County\ttown\t44.9\t-72.9\t30\tcousub\t'
    ].join('\n')))
    expect(gaz.lookup('sample', 'VT')).toHaveLength(1)
    expect(gaz.lookup('Exampleton')).toHaveLength(1)
    const twins = gaz.lookup('twin', 'VT')
    expect(twins).toHaveLength(2)
    expect(twins[0]?.id).not.toBe(twins[1]?.id)
    expect(resolveTown('Twin, VT', gaz).status).toBe('ambiguous')
  })

  it('fails loudly on a malformed file', () => {
    expect(() => parseGazetteerTsv('wrong header\n')).toThrow(/header/)
    expect(() => parseGazetteerTsv(`${header}\nA\tVT\tC\tcity\tnope\t-72\t1\tplace\t`)).toThrow(/bad row/)
    expect(() => parseGazetteerTsv(`${header}\nA\tVT\tC\tcity\t44`)).toThrow(/bad row/)
  })
})

// Review of PR #2, finding 1: townships next to a same-name borough were merged away by the build.
describe('same-name borough and township both kept', () => {
  it.each([
    ['Hopewell Township, Mercer County, NJ', 'Mercer County', 58],
    ['Chester Township, Morris County, NJ', 'Morris County', 29],
    ['Mendham Township, NJ', 'Morris County', 17],
    ['Clinton Township, Lenawee County, MI', 'Lenawee County', 15],
    // "Township" also finds a charter township.
    ['Clinton Township, Macomb, MI', 'Macomb County', 25]
  ])('finds %s as the township', (input, county, minSqMi) => {
    const r = resolveTown(input)
    expect(r.status).toBe('found')
    if (r.status !== 'found') return
    expect(r.place.type).toMatch(/township/)
    expect(r.place.counties).toEqual([county])
    expect(r.place.landSqMi).toBeGreaterThan(minSqMi)
  })

  it('lists every Washington township in New Jersey, including Warren County\'s', () => {
    const r = resolveTown('Washington, NJ')
    expect(r.status).toBe('ambiguous')
    if (r.status !== 'ambiguous') return
    const labels = r.candidates.map(c => c.label)
    expect(labels).toContain('Washington township, Warren County, NJ')
    expect(labels).toContain('Washington borough, Warren County, NJ')
  })

  it('still lists a town given as both a place and a county subdivision once', () => {
    expect(getGazetteer().lookup('Hoboken', 'NJ')).toHaveLength(1)
    const louisville = resolveTown('Louisville, KY')
    expect(louisville.status).toBe('found')
    if (louisville.status === 'found') expect(louisville.place.landSqMi).toBeGreaterThan(200)
  })
})

// Finding 2: a borough or village was picked over larger same-name townships with no question.
describe('borough or village next to same-name townships', () => {
  it('asks which Franklin, New Jersey, with each county', () => {
    const r = resolveTown('Franklin, NJ')
    expect(r.status).toBe('ambiguous')
    if (r.status !== 'ambiguous') return
    const labels = r.candidates.map(c => c.label)
    expect(labels).toContain('Franklin township, Somerset County, NJ')
    expect(labels).toContain('Franklin borough, Sussex County, NJ')
    expect(r.candidates.every(c => c.counties.length > 0)).toBe(true)
  })

  it.each(['Clinton, MI', 'Chester, NJ'])('asks about %s', (input) => {
    expect(resolveTown(input).status).toBe('ambiguous')
  })

  it('tells the model to give the type when two candidates share a county', () => {
    const r = resolveTown('Chester, NJ')
    if (r.status !== 'ambiguous') throw new Error('expected ambiguous')
    expect(r.message).toMatch(/"Chester (township|borough)"/)
  })

  it('keeps a city over a smaller same-name township in its own county', () => {
    const r = resolveTown('Ann Arbor, MI')
    expect(r.status).toBe('found')
    if (r.status === 'found') expect(r.place.type).toBe('city')
  })

  const header = 'name\tstate\tcounties\ttype\tlat\tlon\tland_sqmi\tkind\taliases'
  const gaz = new Gazetteer(parseGazetteerTsv([
    header,
    'Borotown\tNJ\tA County\tborough\t40.0\t-74.0\t1.5\tplace\t',
    'Borotown\tNJ\tA County\ttownship\t40.01\t-74.01\t30\tcousub\t',
    'Bigcity\tNJ\tA County\tcity\t40.5\t-74.5\t30\tplace\t',
    'Bigcity\tNJ\tA County\ttownship\t40.55\t-74.55\t5\tcousub\t',
    'Farcity\tNJ\tA County\tcity\t40.5\t-74.5\t30\tplace\t',
    'Farcity\tNJ\tB County\ttownship\t41.5\t-74.5\t5\tcousub\t',
    'Ohiocity\tOH\tA County\tcity\t40.0\t-83.0\t5\tplace\t',
    'Ohiocity\tOH\tB County\ttownship\t40.5\t-83.5\t36\tcousub\t'
  ].join('\n')))

  it.each([
    ['Borotown, NJ', 'ambiguous'],
    ['Bigcity, NJ', 'found'],
    ['Farcity, NJ', 'ambiguous'],
    ['Ohiocity, OH', 'found']
  ])('synthetic %s is %s', (input, status) => {
    expect(resolveTown(input, gaz).status).toBe(status)
  })
})

// Finding 5: common spellings.
describe('spellings', () => {
  it.each([
    ['Hamilton Twp., Mercer, NJ', 'NJ', 'Hamilton'],
    ['Hamilton, Mercer County, N.J.', 'NJ', 'Hamilton'],
    ['Austin, Tex.', 'TX', 'Austin'],
    ['Portland, Ore', 'OR', 'Portland'],
    ['Seattle, Wash.', 'WA', 'Seattle'],
    ['Sacramento, Calif.', 'CA', 'Sacramento'],
    ['Charleston, W. Va.', 'WV', 'Charleston'],
    ['Mc Allen, TX', 'TX', 'McAllen'],
    ['De Kalb, IL', 'IL', 'DeKalb']
  ])('finds %s', (input, state, name) => {
    const r = resolveTown(input)
    expect(r.status).toBe('found')
    if (r.status !== 'found') return
    expect(r.place.state).toBe(state)
    expect(r.place.name).toBe(name)
  })
})

// Finding 6: Connecticut's data uses planning regions, people use the old counties.
describe('county that matches no town', () => {
  it('finds a Connecticut town given its pre-2022 county, with a note', () => {
    const r = resolveTown('Greenwich, Fairfield County, CT')
    expect(r.status).toBe('found')
    if (r.status !== 'found') return
    expect(r.place.name).toBe('Greenwich')
    expect(r.note).toMatch(/planning regions/)
  })

  it('reports a wrong county for a one-of-a-kind name as not found, with that town suggested', () => {
    const r = resolveTown('Ewing, Bergen County, NJ')
    expect(r.status).toBe('not_found')
    if (r.status !== 'not_found') return
    expect(r.suggestions.map(s => s.label)).toEqual(['Ewing township, Mercer County, NJ'])
  })
})
