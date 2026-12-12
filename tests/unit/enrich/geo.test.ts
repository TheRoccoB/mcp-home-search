import { describe, expect, it } from 'vitest'
import {
  bboxAreaDegrees,
  haversineMiles,
  padBBox,
  pointToBBoxMiles,
  pointToPolylineMiles,
  pointToSegmentMiles,
  roundMiles
} from '../../../src/enrich/index.js'

describe('geo', () => {
  it('measures great-circle distance in miles', () => {
    // Austin to Dallas city halls: about 182 miles.
    const d = haversineMiles({ lat: 30.2649, lon: -97.7472 }, { lat: 32.7767, lon: -96.797 })
    expect(d).toBeGreaterThan(178)
    expect(d).toBeLessThan(186)
    expect(haversineMiles({ lat: 40, lon: -75 }, { lat: 40, lon: -75 })).toBe(0)
  })

  it('measures distance to a segment and a polyline', () => {
    // A segment running east-west, and a point 0.01 degrees north of its middle (~0.69 mi).
    const a = { lat: 30, lon: -97.01 }
    const b = { lat: 30, lon: -96.99 }
    const p = { lat: 30.01, lon: -97 }
    expect(pointToSegmentMiles(p, a, b)).toBeCloseTo(0.691, 2)
    // Past the end of the segment, the distance is to the end point.
    const q = { lat: 30, lon: -96.98 }
    expect(pointToSegmentMiles(q, a, b)).toBeCloseTo(haversineMiles(q, b), 3)
    expect(pointToPolylineMiles(p, [a, b, { lat: 30.01, lon: -96.99 }])).toBeCloseTo(0.598, 2)
    expect(pointToPolylineMiles(p, [])).toBe(Infinity)
  })

  it('measures distance to a box as zero inside it', () => {
    const box = { south: 30, west: -98, north: 31, east: -97 }
    expect(pointToBBoxMiles({ lat: 30.5, lon: -97.5 }, box)).toBe(0)
    expect(pointToBBoxMiles({ lat: 31.01, lon: -97.5 }, box)).toBeCloseTo(0.691, 2)
  })

  it('pads boxes outward onto a grid so nearby searches share a cache key', () => {
    const a = padBBox({ south: 30.2512, west: -97.7701, north: 30.2533, east: -97.7655 }, 1)
    const b = padBBox({ south: 30.2509, west: -97.7699, north: 30.2531, east: -97.7651 }, 1)
    expect(a).toEqual(b)
    expect(a.south).toBeLessThanOrEqual(30.2512 - 1 / 69.1)
    expect(a.north).toBeGreaterThanOrEqual(30.2533 + 1 / 69.1)
    expect(bboxAreaDegrees(a)).toBeGreaterThan(0)
  })

  it('rounds miles for display', () => {
    expect(roundMiles(0.12345)).toBe(0.12)
    expect(roundMiles(3.456)).toBe(3.5)
  })
})
