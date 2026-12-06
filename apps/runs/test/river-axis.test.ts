import { describe, expect, it } from 'vitest'

import { BREAK_PX, dotRadius, panned, squeezedAxis, tOf, UNMEASURED_RADIUS, uOf, uOfX, WHOLE, xOfU, zoomed } from '../src/river/axis'

const MIN = 60_000
const T0 = Date.parse('2026-11-20T21:39:00Z')

describe('the squeezed axis', () => {
  it('maps clock time straight across when there is no idle gap', () => {
    const axis = squeezedAxis(T0, T0 + 60 * MIN, [], 1000)
    expect(axis.breaks).toEqual([])
    expect(uOf(axis, T0)).toBe(0)
    expect(uOf(axis, T0 + 15 * MIN)).toBeCloseTo(0.25)
    expect(uOf(axis, T0 + 60 * MIN)).toBe(1)
    expect(tOf(axis, 0.5)).toBeCloseTo(T0 + 30 * MIN)
  })

  it('squeezes each idle gap to a 26 px break, and the stretches share the rest by length', () => {
    // 72 min run: active 0-20, idle 20-38, active 38-60, idle 60-70 (10 min), active 70-72.
    const gaps = [
      { startedAt: T0 + 20 * MIN, endedAt: T0 + 38 * MIN },
      { startedAt: T0 + 60 * MIN, endedAt: T0 + 70 * MIN },
    ]
    const width = 1000
    const axis = squeezedAxis(T0, T0 + 72 * MIN, gaps, width)
    expect(axis.breaks).toHaveLength(2)
    for (const b of axis.breaks) expect(xOfU(b.u1, WHOLE, width) - xOfU(b.u0, WHOLE, width)).toBeCloseTo(BREAK_PX)
    const widths = axis.stretches.map((s) => s.u1 - s.u0)
    const active = 1 - (2 * BREAK_PX) / width
    expect(widths[0]).toBeCloseTo((20 / 44) * active)
    expect(widths[1]).toBeCloseTo((22 / 44) * active)
    expect(widths[2]).toBeCloseTo((2 / 44) * active)
    expect(axis.stretches.at(-1)?.u1).toBeCloseTo(1)
    // A time in a stretch goes there and back; a time in a break sits mid-break.
    for (const m of [0, 5, 19.9, 38, 45, 60, 70, 71, 72]) expect(tOf(axis, uOf(axis, T0 + m * MIN))).toBeCloseTo(T0 + m * MIN, -1)
    const [first] = axis.breaks
    if (first === undefined) throw new Error('no break')
    expect(uOf(axis, T0 + 30 * MIN)).toBeCloseTo((first.u0 + first.u1) / 2)
    expect(tOf(axis, (first.u0 + first.u1) / 2)).toBe(T0 + 20 * MIN)
    // u never goes back as time goes on.
    let last = -1
    for (let m = -5; m <= 80; m += 0.5) {
      const u = uOf(axis, T0 + m * MIN)
      expect(u).toBeGreaterThanOrEqual(last)
      last = u
    }
  })

  it('clips gaps to the run, merges overlaps, and narrows breaks that would take over half the width', () => {
    const axis = squeezedAxis(T0, T0 + 100 * MIN, [
      { startedAt: T0 - 10 * MIN, endedAt: T0 + 5 * MIN },
      { startedAt: T0 + 40 * MIN, endedAt: T0 + 50 * MIN },
      { startedAt: T0 + 45 * MIN, endedAt: T0 + 55 * MIN },
      { startedAt: T0 + 120 * MIN, endedAt: T0 + 130 * MIN },
    ], 1000)
    expect(axis.breaks.map((b) => [b.t0 - T0, b.t1 - T0])).toEqual([[0, 5 * MIN], [40 * MIN, 55 * MIN]])
    const many = Array.from({ length: 40 }, (_, i) => ({ startedAt: T0 + (i * 2 + 1) * MIN, endedAt: T0 + (i * 2 + 2) * MIN }))
    const narrow = squeezedAxis(T0, T0 + 100 * MIN, many, 1000)
    expect(narrow.breaks.reduce((n, b) => n + b.u1 - b.u0, 0)).toBeCloseTo(0.5)
  })

  it('merges gaps that touch into one break, and puts a break at the very start at u = 0', () => {
    const touching = squeezedAxis(T0, T0 + 60 * MIN, [
      { startedAt: T0 + 10 * MIN, endedAt: T0 + 20 * MIN },
      { startedAt: T0 + 20 * MIN, endedAt: T0 + 30 * MIN },
    ], 1000)
    expect(touching.breaks.map((b) => [b.t0 - T0, b.t1 - T0])).toEqual([[10 * MIN, 30 * MIN]])
    const first = squeezedAxis(T0, T0 + 60 * MIN, [{ startedAt: T0, endedAt: T0 + 20 * MIN }], 1000)
    expect(first.breaks[0]?.u0).toBe(0)
    expect(first.breaks[0]?.u1).toBeCloseTo(BREAK_PX / 1000)
    expect(uOf(first, T0 + 20 * MIN)).toBeCloseTo(BREAK_PX / 1000)
    expect(uOf(first, T0 + 60 * MIN)).toBeCloseTo(1)
  })

  it('never divides by a zero span, and ignores a zoom factor of zero or less', () => {
    const flat = { startU: 0.5, endU: 0.5 }
    expect(Number.isFinite(xOfU(0.6, flat, 800))).toBe(true)
    expect(zoomed(WHOLE, 0.5, 0)).toEqual(WHOLE)
    expect(zoomed(WHOLE, 0.5, -2)).toEqual(WHOLE)
    expect(zoomed(WHOLE, 0.5, Number.NaN)).toEqual(WHOLE)
  })

  it('zooms about the pointer, pans, and stays inside the axis', () => {
    const z = zoomed(WHOLE, 0.3, 4)
    expect(z.endU - z.startU).toBeCloseTo(0.25)
    // The anchor keeps its place on screen, both ways.
    expect(uOfX(xOfU(0.3, WHOLE, 800), z, 800)).toBeCloseTo(0.3)
    expect(xOfU(0.3, z, 800)).toBeCloseTo(xOfU(0.3, WHOLE, 800))
    expect(panned(z, -1)).toEqual({ startU: 0, endU: z.endU - z.startU })
    const right = panned(z, 5)
    expect(right.endU).toBe(1)
    expect(zoomed(z, 0.5, 0.01)).toEqual(WHOLE)
  })

  it('sizes dots by the log of tokens, 2 to 7 px, and never hides an unmeasured step', () => {
    expect(dotRadius(null, 'short', WHOLE)).toBe(UNMEASURED_RADIUS)
    expect(dotRadius(1, 'short', WHOLE)).toBe(2)
    expect(dotRadius(1e9, 'short', WHOLE)).toBe(7)
    expect(dotRadius(25_000, 'short', WHOLE)).toBeCloseTo(2.5)
    expect(dotRadius(25_000, 'short', { startU: 0, endU: 0.25 })).toBeGreaterThan(dotRadius(25_000, 'short', WHOLE))
    expect(dotRadius(25_000, 'long', WHOLE)).toBeLessThan(dotRadius(25_000, 'short', WHOLE))
  })
})
