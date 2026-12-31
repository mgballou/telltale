// The river's drawing model: what gets drawn where, without a canvas. Every run here is made up.

import { dollars, duration, instant, PRICES_VERSION, runId, sessionId, stepId } from 'agent-logs'
import { describe, expect, it } from 'vitest'

import type { RecordRow, StepRow } from '../src/reader/api'
import { BREAK_PX, UNMEASURED_RADIUS, WHOLE, zoomed } from '../src/river/axis'
import { dotAt, PLOT_INSET_PX, riverFrame, riverLayout, riverStepsOf, viewShowing } from '../src/river/model'
import type { RiverData, RiverFrame, RiverStep } from '../src/river/model'

const SEC = 1000
const MIN = 60 * SEC
const HOUR = 60 * MIN
const T0 = Date.UTC(2026, 10, 20, 21, 39)
const at = (h: number, m: number, s = 0): number => T0 + ((h - 21) * 60 + (m - 39)) * MIN + s * SEC
const SIZE = { width: 1400, height: 300 }
const measure = (text: string): number => text.length * 7
const OPTS = { measure, timeZone: 'UTC' }

let seq = 0
function step(t: number, category: RiverStep['category'] = 'Read', tokens: number | null = 25_000): RiverStep {
  seq += 1
  return { id: `s-${String(seq)}`, sequenceIndex: seq, category, startedAt: t, tokens }
}

/**
 * A 72-minute run, 21:39 to 22:51: steps of every tool and one spawn, a wait at 22:16:08 for
 * 1m 12s, idle from 22:20 to 22:38, and a wait at 22:48 for 24 s.
 */
function shortRun(): RiverData {
  seq = 0
  const steps: RiverStep[] = []
  for (let m = 0; m < 36; m += 3) steps.push(step(at(21, 40) + m * MIN, (['Read', 'Command', 'Edit', 'Web'] as const)[m % 4]))
  steps.push(step(at(21, 52), 'Agent', 900))
  steps.push(step(at(22, 17, 30), 'Edit'))
  steps.push(step(at(22, 19), 'Command', null))
  for (let m = 0; m < 9; m += 1) steps.push(step(at(22, 38, 30) + m * MIN, 'Edit'))
  steps.push(step(at(22, 49), 'Read'))
  steps.push(step(at(22, 50, 30), 'Web'))
  return {
    start: T0,
    end: at(22, 51),
    mode: 'short',
    steps: steps.sort((a, b) => a.startedAt - b.startedAt),
    waits: [
      { id: 'w-1', startedAt: at(22, 16, 8), endedAt: at(22, 17, 20) },
      { id: 'w-2', startedAt: at(22, 48), endedAt: at(22, 48, 24) },
    ],
    idleGaps: [{ id: 'g-1', startedAt: at(22, 20), endedAt: at(22, 38), includesWait: false }],
  }
}

const frameOf = (data: RiverData, view = WHOLE, size = SIZE): RiverFrame => riverFrame(riverLayout(data, size.width), view, size, OPTS)

describe('the river at the whole view', () => {
  const data = shortRun()
  const f = frameOf(data)

  it('draws one dot per step, left to right on one straight line', () => {
    expect(f.dots).toHaveLength(data.steps.length)
    for (const d of f.dots) expect(d.y).toBe(f.y0)
    for (let i = 1; i < f.dots.length; i += 1) expect(f.dots[i]?.x).toBeGreaterThanOrEqual(f.dots[i - 1]?.x ?? 0)
    expect(f.dots[0]?.x).toBeGreaterThan(PLOT_INSET_PX)
    expect(f.dots.at(-1)?.x).toBeLessThan(SIZE.width - PLOT_INSET_PX)
  })

  it('runs the stream from the run’s start to its end, the axis below it', () => {
    expect(f.left).toBe(PLOT_INSET_PX)
    expect(f.plotWidth).toBe(SIZE.width - 2 * PLOT_INSET_PX)
    expect(f.segments[0]?.x0).toBeCloseTo(PLOT_INSET_PX)
    expect(f.segments.at(-1)?.x1).toBeCloseTo(SIZE.width - PLOT_INSET_PX)
    expect(f.axisY).toBeGreaterThan(f.y0)
    expect(f.axisY).toBeLessThan(SIZE.height)
  })

  it('cuts the stream and the axis with one 26 px break at the same x for each idle gap', () => {
    expect(f.breaks).toHaveLength(1)
    const [b] = f.breaks
    if (b === undefined) throw new Error('no break')
    expect(b.stream.x1 - b.stream.x0).toBeCloseTo(BREAK_PX)
    expect(b.axis.x0).toBeCloseTo(b.stream.x0)
    expect(b.axis.x1).toBeCloseTo(b.stream.x1)
    // Nothing of the stream or the axis is drawn inside the break.
    for (const s of f.segments) expect(s.x1 <= b.stream.x0 + 1e-6 || s.x0 >= b.stream.x1 - 1e-6).toBe(true)
    for (const s of f.axisSegments) expect(s.x1 <= b.axis.x0 + 1e-6 || s.x0 >= b.axis.x1 - 1e-6).toBe(true)
    expect(b.wait).toBe(false)
  })

  it('draws each wait as a dashed gap in the stream with no dot inside it', () => {
    expect(f.waits.map((w) => w.id)).toEqual(['w-1', 'w-2'])
    const dashed = f.segments.filter((s) => s.kind === 'wait')
    expect(dashed).toHaveLength(2)
    for (const w of f.waits) {
      expect(w.x1).toBeGreaterThan(w.x0)
      expect(dashed.some((s) => Math.abs(s.x0 - w.x0) < 1e-6 && Math.abs(s.x1 - w.x1) < 1e-6)).toBe(true)
      for (const d of f.dots) expect(d.x > w.x0 && d.x < w.x1).toBe(false)
    }
  })

  it('labels each wait above the stream and the break with its idle time', () => {
    const texts = f.labels.map((l) => `${l.kind}:${l.text}`)
    expect(texts).toEqual(['wait:waited on you 1m 12s', 'idle:idle 18m', 'wait:waited on you 24s'])
    for (const l of f.labels) expect(l.y).toBeLessThan(f.y0)
    // Each label sits over its own gap.
    const w1 = f.waits[0]
    const label = f.labels[0]
    if (w1 === undefined || label === undefined) throw new Error('no wait')
    expect(label.x).toBeLessThanOrEqual((w1.x0 + w1.x1) / 2)
    expect(label.x + measure(label.text)).toBeGreaterThanOrEqual((w1.x0 + w1.x1) / 2)
  })

  it('colors a dot by its tool, and sizes it by tokens, an unmeasured step at 2.5 px', () => {
    const unmeasured = f.dots.find((d) => data.steps[d.index]?.tokens === null)
    expect(unmeasured?.r).toBe(UNMEASURED_RADIUS)
    const spawn = f.dots.find((d) => data.steps[d.index]?.category === 'Agent')
    const edit = f.dots.find((d) => data.steps[d.index]?.category === 'Edit')
    expect(spawn?.r).toBeLessThan(edit?.r ?? 0)
    for (const d of f.dots) expect(d.r).toBeGreaterThanOrEqual(2 * 0.55)
  })

  it('writes clock times under the axis, none overlapping', () => {
    expect(f.ticks.length).toBeGreaterThan(3)
    expect(f.ticks[0]?.label).toBe('21:39')
    expect(f.ticks.some((t) => t.label === '22:38')).toBe(true)
    for (let i = 1; i < f.ticks.length; i += 1) {
      const a = f.ticks[i - 1]
      const b = f.ticks[i]
      if (a === undefined || b === undefined) continue
      expect(b.labelX).toBeGreaterThan(a.labelX + measure(a.label))
    }
    // The times either side of a break read outward from it, so both fit.
    const b = f.breaks[0]
    const before = f.ticks.find((t) => t.label === '22:20')
    const after = f.ticks.find((t) => t.label === '22:38')
    expect(before?.x).toBeCloseTo(b?.axis.x0 ?? 0)
    expect((before?.labelX ?? 0) + measure('22:20')).toBeCloseTo(b?.axis.x0 ?? 0)
    expect(after?.labelX).toBeCloseTo(b?.axis.x1 ?? 0)
  })
})

describe('zoom and pan', () => {
  const data = shortRun()
  const layout = riverLayout(data, SIZE.width)

  it('widens a break with the zoom and keeps only the dots in view', () => {
    const whole = riverFrame(layout, WHOLE, SIZE, OPTS)
    const b = whole.breaks[0]
    if (b === undefined) throw new Error('no break')
    const anchor = (b.stream.x0 - whole.left) / whole.plotWidth
    const view = zoomed(WHOLE, anchor, 4)
    const near = riverFrame(layout, view, SIZE, OPTS)
    const zb = near.breaks[0]
    expect(zb).toBeDefined()
    expect((zb?.stream.x1 ?? 0) - (zb?.stream.x0 ?? 0)).toBeCloseTo(BREAK_PX * 4)
    expect(zb?.stream.x0).toBeCloseTo(b.stream.x0)
    expect(near.dots.length).toBeLessThan(whole.dots.length)
    for (const d of near.dots) expect(d.x).toBeGreaterThanOrEqual(near.left - 8)
    // Lines stop at the plot's edges.
    for (const s of [...near.segments, ...near.axisSegments]) {
      expect(s.x0).toBeGreaterThanOrEqual(near.left)
      expect(s.x1).toBeLessThanOrEqual(near.left + near.plotWidth)
    }
  })

  it('leaves out a break and a wait out of view', () => {
    const f = riverFrame(layout, { startU: 0, endU: 0.2 }, SIZE, OPTS)
    expect(f.breaks).toHaveLength(0)
    expect(f.waits).toHaveLength(0)
    expect(f.labels).toHaveLength(0)
  })

  it('pans a selection into view', () => {
    const v = viewShowing({ startU: 0, endU: 0.2 }, 0.5)
    expect(v.startU).toBeLessThan(0.5)
    expect(v.endU).toBeGreaterThan(0.5)
    expect(v.endU - v.startU).toBeCloseTo(0.2)
    const same = { startU: 0.4, endU: 0.6 }
    expect(viewShowing(same, 0.5)).toBe(same)
  })
})

describe('a wait longer than the idle threshold', () => {
  it('shows as a break labelled with the wait, with no dashed gap', () => {
    seq = 0
    const start = Date.UTC(2026, 10, 20, 9)
    const data: RiverData = {
      start,
      end: start + 5 * HOUR,
      mode: 'long',
      steps: [step(start + MIN), step(start + 30 * MIN), step(start + 4 * HOUR + 10 * MIN), step(start + 5 * HOUR - MIN)],
      waits: [{ id: 'w-long', startedAt: start + 31 * MIN, endedAt: start + 4 * HOUR }],
      idleGaps: [{ id: 'g-long', startedAt: start + 31 * MIN, endedAt: start + 4 * HOUR, includesWait: true }],
    }
    const f = frameOf(data)
    expect(f.waits).toHaveLength(0)
    expect(f.segments.filter((s) => s.kind === 'wait')).toHaveLength(0)
    expect(f.breaks).toHaveLength(1)
    expect(f.breaks[0]?.wait).toBe(true)
    expect(f.waitsInBreaks).toEqual(['w-long'])
    expect(f.labels.map((l) => `${l.kind}:${l.text}`)).toEqual(['wait:waited on you 3h 29m'])
  })

  it('counts a wait that crosses two breaks only in its best-overlap break', () => {
    seq = 0
    const start = Date.UTC(2026, 10, 20, 9)
    const data: RiverData = {
      start,
      end: start + 6 * HOUR,
      mode: 'short',
      steps: [step(start), step(start + 6 * HOUR)],
      waits: [{ id: 'w-crossing', startedAt: start + 54 * MIN, endedAt: start + 3 * HOUR + 12 * MIN }],
      idleGaps: [
        { id: 'g-first', startedAt: start + HOUR, endedAt: start + 2 * HOUR + 12 * MIN, includesWait: true },
        { id: 'g-second', startedAt: start + 3 * HOUR, endedAt: start + 4 * HOUR, includesWait: true },
      ],
    }

    const f = frameOf(data)
    expect(f.breaks.map((b) => b.wait)).toEqual([true, false])
    expect(f.waitsInBreaks).toEqual(['w-crossing'])
  })
})

describe('labels that would overlap', () => {
  it('take a second row, then drop, so none sits on another', () => {
    seq = 0
    const start = Date.UTC(2026, 10, 20, 9)
    const waits = [0, 1, 2, 3].map((i) => ({ id: `w-${String(i)}`, startedAt: start + (10 + i * 2) * MIN, endedAt: start + (11 + i * 2) * MIN }))
    const data: RiverData = { start, end: start + 3 * HOUR, mode: 'short', steps: [step(start), step(start + 3 * HOUR)], waits, idleGaps: [] }
    const f = frameOf(data)
    expect(f.waits).toHaveLength(4)
    expect(f.labels).toHaveLength(2)
    expect(new Set(f.labels.map((l) => l.y)).size).toBe(2)
    for (const row of new Set(f.labels.map((l) => l.y))) {
      const on = f.labels.filter((l) => l.y === row)
      for (let i = 1; i < on.length; i += 1) expect(on[i]?.x).toBeGreaterThan((on[i - 1]?.x ?? 0) + measure(on[i - 1]?.text ?? ''))
    }
  })
})

describe('a long run’s labels', () => {
  it('show once a working day or less is in view', () => {
    seq = 0
    const start = Date.UTC(2026, 10, 6, 9)
    const DAY = 24 * HOUR
    const steps = [0, 1, 2].flatMap((d) => [step(start + d * DAY), step(start + d * DAY + 8 * HOUR)])
    const waits = [0, 1].map((d) => ({ id: `w-${String(d)}`, startedAt: start + d * DAY + 8 * HOUR, endedAt: start + (d + 1) * DAY }))
    const idleGaps = waits.map((w) => ({ ...w, id: `n-${w.id}`, includesWait: true }))
    const data: RiverData = { start, end: start + 2 * DAY + 8 * HOUR, mode: 'long', steps, waits, idleGaps }
    const layout = riverLayout(data, SIZE.width)
    expect(riverFrame(layout, WHOLE, SIZE, OPTS).labels).toHaveLength(0)
    // 24 h of active time in all: a third of the axis holds 8 h.
    const near = riverFrame(layout, { startU: 0.2, endU: 0.53 }, SIZE, OPTS)
    expect(near.labels.map((l) => l.text)).toEqual(['waited on you 16h'])
  })
})

describe('a run over several days', () => {
  it('puts the date on the first tick of each day', () => {
    seq = 0
    const start = Date.UTC(2026, 10, 6, 9)
    const steps = [0, 1, 2].flatMap((d) => [step(start + d * 24 * HOUR), step(start + d * 24 * HOUR + 8 * HOUR)])
    const idleGaps = [0, 1].map((d) => ({ id: `n-${String(d)}`, startedAt: start + d * 24 * HOUR + 8 * HOUR, endedAt: start + (d + 1) * 24 * HOUR, includesWait: false }))
    const f = frameOf({ start, end: start + 2 * 24 * HOUR + 8 * HOUR, mode: 'long', steps, waits: [], idleGaps }, WHOLE, { width: 1400, height: 300 })
    expect(f.breaks).toHaveLength(2)
    expect(f.ticks[0]?.label).toBe('Nov 6 09:00')
    expect(f.ticks.some((t) => t.label === 'Nov 7 09:00')).toBe(true)
    expect(f.ticks.filter((t) => t.label.startsWith('Nov')).length).toBeLessThanOrEqual(3)
  })
})

describe('a run of seconds', () => {
  it('writes seconds on the axis, and never the same time twice', () => {
    seq = 0
    const f = frameOf({ start: T0, end: T0 + 20 * SEC, mode: 'short', steps: [], waits: [], idleGaps: [] })
    expect(f.ticks.map((t) => t.label)).toEqual(['21:39:00', '21:39:10', '21:39:20'])
    const instant = frameOf({ start: T0, end: T0, mode: 'short', steps: [], waits: [], idleGaps: [] })
    expect(new Set(instant.ticks.map((t) => t.label)).size).toBe(instant.ticks.length)
  })
})

describe('a run with no tool calls', () => {
  it('draws the straight baseline and no dot', () => {
    const f = frameOf({ start: T0, end: T0 + 5 * MIN, mode: 'short', steps: [], waits: [], idleGaps: [] })
    expect(f.dots).toHaveLength(0)
    expect(f.segments).toEqual([{ x0: PLOT_INSET_PX, x1: SIZE.width - PLOT_INSET_PX, kind: 'stream' }])
    expect(f.breaks).toHaveLength(0)
  })

  it('draws a run of one instant without dividing by zero', () => {
    seq = 0
    const f = frameOf({ start: T0, end: T0, mode: 'short', steps: [step(T0)], waits: [], idleGaps: [] })
    expect(f.dots).toHaveLength(1)
    expect(Number.isFinite(f.dots[0]?.x)).toBe(true)
  })
})

describe('hover and selection', () => {
  const data = shortRun()
  const f = frameOf(data)

  it('finds the dot under the pointer, and none away from the stream', () => {
    const d = f.dots[5]
    if (d === undefined) throw new Error('no dot')
    expect(dotAt(f, d.x + 1, d.y - 1)?.index).toBe(d.index)
    expect(dotAt(f, d.x, d.y + 40)).toBeNull()
    expect(dotAt(f, 2, f.y0)).toBeNull()
  })

  it('keeps the hit area at the six pixel minimum for a small dot', () => {
    const small = frameOf({ start: T0, end: T0 + MIN, mode: 'short', steps: [step(T0, 'Read', null)], waits: [], idleGaps: [] })
    const dot = small.dots[0]
    if (dot === undefined) throw new Error('no dot')
    expect(dot.r).toBe(2.5)
    expect(dotAt(small, dot.x + 5.9, dot.y)?.index).toBe(dot.index)
    expect(dotAt(small, dot.x + 6.1, dot.y)).toBeNull()
  })
})

describe('steps from the reader’s rows', () => {
  const root = sessionId('root-1')
  const cost = { kind: 'priced', dollars: dollars(0.01), priceTableVersion: PRICES_VERSION } as const
  const row = (id: string, session: string, t: number, measured: boolean): RecordRow => ({
    kind: 'step',
    step: {
      id: stepId(id),
      callId: id,
      apiCallId: id,
      sessionId: sessionId(session),
      sequenceIndex: Number(id.slice(1)),
      rawToolName: 'Read',
      startedAt: instant(t),
      endedAt: null,
      duration: null,
      isError: false,
      filesTouched: [],
      summary: 'read a file',
      tokenShare: measured ? { kind: 'measured', tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 } } : { kind: 'unmeasured', why: 'the API call carried no usage' },
      tokenShareTotal: measured ? 2 : 0,
      costShare: cost,
      category: 'Read',
    } as unknown as StepRow,
  })

  it('keeps every session’s steps in time order, each with its lane’s session, an unmeasured one with no tokens', () => {
    const rows: RecordRow[] = [
      row('s3', 'root-1', T0 + 3 * MIN, true),
      row('s1', 'root-1', T0 + MIN, false),
      { kind: 'wait', wait: { id: 'w', runId: runId('r'), turnId: 't', startedAt: instant(T0), endedAt: instant(T0 + MIN), duration: duration(MIN) } },
      row('s2', 'sub-1', T0 + 2 * MIN, true),
    ]
    const steps = riverStepsOf(rows, root)
    expect(steps.map((s) => s.id)).toEqual(['s1', 's2', 's3'])
    expect(steps.map((s) => s.agent)).toEqual([null, 'sub-1', null])
    expect(steps[0]?.tokens).toBeNull()
    expect(steps[1]?.tokens).toBe(2)
    expect(steps[1]?.row.summary).toBe('read a file')
  })
})

describe('failures and limit stops on the river', () => {
  const base = shortRun()

  it('draws nothing for a run with neither', () => {
    const f = frameOf(base)
    expect([f.failures, f.limitStops]).toEqual([[], []])
  })

  it('joins failures that fall together into one mark with their count, and keeps one apart', () => {
    const f = frameOf({ ...base, failures: [at(21, 45), at(21, 45, 5), at(21, 45, 9), at(22, 45)] })
    expect(f.failures.map((m) => m.count)).toEqual([3, 1])
    expect(f.failures[0]?.labelX).not.toBeNull()
    expect(f.failures[1]?.labelX).toBeNull()
  })

  it('parts a cluster as the view zooms in, and leaves out what is off the plot', () => {
    const data = { ...base, failures: [at(21, 45), at(21, 45, 20), at(22, 45)] }
    expect(frameOf(data).failures.map((m) => m.count)).toEqual([2, 1])
    expect(frameOf(data, { startU: 0.05, endU: 0.15 }).failures.map((m) => m.count)).toEqual([1, 1])
  })

  it('labels a limit stop, counts those that fall together, and never sets one label on another', () => {
    const f = frameOf({ ...base, limitStops: [at(21, 45), at(21, 45, 5), at(21, 47), at(22, 45)] })
    expect(f.limitStops.map((m) => m.label?.text ?? null)).toEqual(['2 limit stops', null, 'limit stop'])
  })
})
