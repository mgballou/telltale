// The record page's shared selection, playhead and view. Every run here is made up.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RecordController } from '../src/record/controller'
import type { RecordChange } from '../src/record/controller'
import { clockText } from '../src/record/clock'
import { squeezedAxis, uOf } from '../src/river/axis'

const SEC = 1000
const MIN = 60 * SEC
const HOUR = 60 * MIN
const T0 = Date.UTC(2026, 10, 20, 9, 0)
const at = (m: number): number => T0 + m * MIN

/** An hour with idle from minute 20 to 40, on a 1,000 px plot. */
const AXIS = squeezedAxis(T0, at(60), [{ startedAt: at(20), endedAt: at(40) }], 1000)
const STEPS = [1, 10, 19, 41, 59].map((m, i) => ({ id: `s${String(i + 1)}`, sequenceIndex: i + 1, startedAt: at(m) }))

let frames: FrameRequestCallback[] = []
let clock = 0
/** Runs frames `ms` apart for `total` ms. */
function run(total: number, ms = 10): void {
  for (let t = 0; t < total; t += ms) {
    clock += ms
    const due = frames
    frames = []
    for (const f of due) f(clock)
  }
}

beforeEach(() => {
  frames = []
  clock = 0
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => frames.push(f))
  vi.stubGlobal('cancelAnimationFrame', () => {
    frames = []
  })
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function made(): { c: RecordController; changes: RecordChange[] } {
  const c = new RecordController()
  c.setAxis(AXIS, 'short')
  c.setSteps(STEPS)
  const changes: RecordChange[] = []
  c.subscribe((change) => changes.push(change))
  return { c, changes }
}

describe('selection', () => {
  it('starts with nothing selected and no playhead', () => {
    const { c } = made()
    expect(c.selection).toBeNull()
    expect(c.playhead).toBeNull()
  })

  it('moves the playhead to a selected step or wait, and says who selected', () => {
    const { c, changes } = made()
    c.select({ kind: 'step', id: 's4', at: at(41), sequenceIndex: 4 }, 'table')
    expect(c.playhead?.u).toBeCloseTo(uOf(AXIS, at(41)))
    expect(c.playhead?.time).toBeCloseTo(at(41), -1)
    expect(changes).toContainEqual({ what: 'selection', source: 'table' })
    c.select({ kind: 'wait', id: 'w1', at: at(12) }, 'river')
    expect(c.selection).toEqual({ kind: 'wait', id: 'w1', at: at(12) })
    expect(c.playhead?.time).toBeCloseTo(at(12), -1)
  })

  it('picks the latest step at or before a point on the scrubber, the first when none is before it', () => {
    const { c } = made()
    c.seekU(uOf(AXIS, at(15)))
    expect(c.selection?.id).toBe('s2')
    c.seekU(0)
    expect(c.selection?.id).toBe('s1')
    c.seekU(uOf(AXIS, at(41)))
    expect(c.selection?.id).toBe('s4')
  })

  it('steps through the steps with Left and Right', () => {
    const { c } = made()
    c.stepBy(1)
    expect(c.selection?.id).toBe('s1')
    c.stepBy(1)
    c.stepBy(1)
    expect(c.selection?.id).toBe('s3')
    c.stepBy(-1)
    expect(c.selection?.id).toBe('s2')
  })

  it('stops at the ends, and Left from nothing picks the last step', () => {
    const { c } = made()
    c.stepBy(-1)
    expect(c.selection?.id).toBe('s5')
    c.stepBy(1)
    expect(c.selection?.id).toBe('s5')
  })

  it('steps from a selected wait to the steps either side of it', () => {
    const { c } = made()
    c.select({ kind: 'wait', id: 'w1', at: at(12) }, 'table')
    c.stepBy(1)
    expect(c.selection?.id).toBe('s3')
    c.select({ kind: 'wait', id: 'w1', at: at(12) }, 'table')
    c.stepBy(-1)
    expect(c.selection?.id).toBe('s2')
  })

  it('keeps stepping from a selected step the river does not draw', () => {
    const { c } = made()
    c.select({ kind: 'step', id: 'hidden', at: at(15), sequenceIndex: 99 }, 'table')
    c.stepBy(1)
    expect(c.selection?.id).toBe('s3')
  })
})

describe('play', () => {
  it('moves at one speed across the drawn axis, so an idle break takes its 26 px and no more', () => {
    const { c } = made()
    c.play()
    run(4000)
    // A short run crosses the whole axis in 8 s at 1×.
    expect(c.playhead?.u).toBeCloseTo(0.5, 2)
    expect(c.playing).toBe(true)
    run(4100)
    expect(c.playhead?.u).toBe(1)
    expect(c.playing).toBe(false)
  })

  it('passes through a break instead of sticking at its start', () => {
    const { c } = made()
    const [gap] = AXIS.breaks
    c.seekU((gap?.u0 ?? 0) - 0.001)
    c.play()
    run(400)
    expect(c.playhead?.u).toBeGreaterThan(gap?.u1 ?? 1)
  })

  it('selects each step as the playhead passes it, and tells of it once each', () => {
    const { c, changes } = made()
    c.play()
    run(8100)
    const picked = changes.filter((x) => x.what === 'selection' && x.source === 'play')
    expect(picked).toHaveLength(STEPS.length)
    expect(c.selection?.id).toBe('s5')
  })

  it('runs 2, 4 and 8 times as fast, and goes back to 1', () => {
    const { c } = made()
    expect(c.speed).toBe(1)
    c.cycleSpeed()
    c.cycleSpeed()
    expect(c.speed).toBe(4)
    c.play()
    run(1000)
    expect(c.playhead?.u).toBeCloseTo(0.5, 2)
    c.cycleSpeed()
    c.cycleSpeed()
    expect(c.speed).toBe(1)
  })

  it('takes a long run across its axis in 20 s', () => {
    const { c } = made()
    c.setAxis(AXIS, 'long')
    c.play()
    run(10_000)
    expect(c.playhead?.u).toBeCloseTo(0.5, 2)
  })

  it('starts over from the end, and a selection made while playing stops it', () => {
    const { c } = made()
    c.seekU(1)
    c.play()
    expect(c.playhead?.u).toBe(0)
    c.select({ kind: 'step', id: 's3', at: at(19), sequenceIndex: 3 }, 'table')
    expect(c.playing).toBe(false)
    expect(frames).toHaveLength(0)
  })

  it('keeps the playhead’s time when the axis is laid out again at another width', () => {
    const { c } = made()
    c.select({ kind: 'step', id: 's4', at: at(41), sequenceIndex: 4 }, 'table')
    const narrow = squeezedAxis(T0, at(60), [{ startedAt: at(20), endedAt: at(40) }], 200)
    c.setAxis(narrow, 'short')
    expect(c.playhead?.u).toBeCloseTo(uOf(narrow, at(41)))
  })
})

describe('steps that arrive with a later page', () => {
  const LATE = { id: 'late', sequenceIndex: 6, startedAt: at(15) }
  const withLate = [...STEPS.slice(0, 2), LATE, ...STEPS.slice(2)]

  it('move a selection the playhead made to the latest one it has reached', () => {
    const { c } = made()
    c.seekU(uOf(AXIS, at(16)))
    expect(c.selection?.id).toBe('s2')
    c.setSteps(withLate)
    expect(c.selection?.id).toBe('late')
  })

  it('leave a step or a wait picked by hand, even one inside an idle break', () => {
    const { c } = made()
    c.select({ kind: 'step', id: 's4', at: at(41), sequenceIndex: 4 }, 'table')
    c.setSteps(withLate)
    expect(c.selection?.id).toBe('s4')
    c.select({ kind: 'wait', id: 'w1', at: at(30) }, 'table')
    c.setSteps(STEPS)
    expect(c.selection?.id).toBe('w1')
    c.play()
    run(10)
    expect(c.selection?.id).toBe('w1')
    run(3000)
    expect(c.selection?.id).toBe('s4')
  })
})

describe('the view', () => {
  it('holds the river’s span and says who moved it', () => {
    const { c, changes } = made()
    c.setView({ startU: 0.2, endU: 0.4 }, 'scrubber')
    expect(c.view).toEqual({ startU: 0.2, endU: 0.4 })
    expect(changes).toContainEqual({ what: 'view', source: 'scrubber' })
  })
})

describe('clockText', () => {
  it('writes minutes and seconds under an hour, hours and minutes from one, days past one', () => {
    expect(clockText(36 * SEC, 5 * MIN)).toBe('00:36')
    expect(clockText(36 * MIN, 72 * MIN)).toBe('00:36')
    expect(clockText(72 * MIN, 72 * MIN)).toBe('01:12')
    expect(clockText(3 * 24 * HOUR + 4 * HOUR + 10 * MIN, 15 * 24 * HOUR)).toBe('3d 04:10')
  })
})
