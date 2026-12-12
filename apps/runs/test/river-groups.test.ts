// A long run's sub-agents grouped by hour, in the drawing model and the controller. Made up.

import { describe, expect, it } from 'vitest'

import { RecordController } from '../src/record/controller'
import { WHOLE } from '../src/river/axis'
import { glyphAt, GROUP_PX, riverFrame, riverLayout } from '../src/river/model'
import type { Fold, RiverData, RiverStep, RiverSubAgent } from '../src/river/model'

const MIN = 60_000
const HOUR = 60 * MIN
const T0 = Date.UTC(2026, 10, 6, 0, 0)
const SIZE = { width: 1000, height: 300 }
const measure = (text: string): number => text.length * 7

/** Three busy hours over four days, three two-minute sub-agents in each. */
const HOURS = [1, 40, 90]
const AGENTS: RiverSubAgent[] = HOURS.flatMap((h) =>
  [0, 1, 2].map((i) => ({ id: `a-${String(h)}-${String(i)}`, parentId: null, spawnStepId: null, agentType: null, startedAt: T0 + h * HOUR + i * 5 * MIN, endedAt: T0 + h * HOUR + (i * 5 + 2) * MIN, stepCount: 1, blocking: false, lane: i % 2 === 0 ? -1 : 1 })),
)
const GROUPS = HOURS.map((h) => {
  const members = AGENTS.filter((a) => a.id.startsWith(`a-${String(h)}-`))
  return { bucketStart: T0 + h * HOUR, startedAt: T0 + h * HOUR, subAgentIds: members.map((a) => a.id), subAgentCount: members.length }
})
const STEPS: RiverStep[] = AGENTS.map((a, i) => ({ id: `s-${String(i)}`, sequenceIndex: i + 1, category: 'Read', startedAt: a.startedAt + 1000, tokens: 10, agent: a.id }))
const DATA: RiverData = { start: T0, end: T0 + 100 * HOUR, mode: 'long', steps: STEPS, subAgents: AGENTS, groups: GROUPS, waits: [], idleGaps: [] }

const frame = (data: RiverData = DATA, view = WHOLE, fold?: Fold) => riverFrame(riverLayout(data, SIZE.width), view, SIZE, { measure, ...(fold === undefined ? {} : { fold }) })

describe('hour groups', () => {
  it('draws one glyph an hour with its count, and no lanes, while sub-agents are under 4 px', () => {
    const f = frame()
    expect(f.pxPerSubAgent).toBeLessThan(GROUP_PX)
    expect(f.glyphs.map((g) => g.count)).toEqual([3, 3, 3])
    expect(f.glyphs.reduce((n, g) => n + g.count, 0)).toBe(AGENTS.length)
    expect(f.lanes).toHaveLength(0)
    expect(f.dots).toHaveLength(0)
    // Neighbors take opposite sides, so their counts do not sit on each other.
    expect(f.glyphs.map((g) => Math.sign(g.y - f.y0))).toEqual([-1, 1, -1])
  })

  it('draws lanes once zoomed until they are 4 px wide, and glyphs again on the way out', () => {
    const near = frame(DATA, { startU: 0, endU: 0.05 })
    expect(near.pxPerSubAgent).toBeGreaterThanOrEqual(GROUP_PX)
    expect(near.glyphs).toHaveLength(0)
    expect(near.lanes.map((l) => l.id)).toEqual(['a-1-0', 'a-1-1', 'a-1-2'])
    expect(near.dots.length).toBeGreaterThan(0)
    expect(frame(DATA, WHOLE).glyphs).toHaveLength(3)
  })

  it('opens one hour into lanes and keeps the others as glyphs', () => {
    const f = frame(DATA, WHOLE, { all: false, hours: new Set([T0 + 40 * HOUR]) })
    expect(f.lanes.map((l) => l.id)).toEqual(['a-40-0', 'a-40-1', 'a-40-2'])
    expect(f.glyphs.map((g) => g.bucket)).toEqual([T0 + HOUR, T0 + 90 * HOUR])
    expect(f.dots).toHaveLength(3)
  })

  it('opens every hour at once', () => {
    const f = frame(DATA, WHOLE, { all: true, hours: new Set() })
    expect(f.glyphs).toHaveLength(0)
    expect(f.lanes).toHaveLength(AGENTS.length)
  })

  it('never groups a short run', () => {
    const f = frame({ ...DATA, mode: 'short' })
    expect(f.glyphs).toHaveLength(0)
    expect(f.lanes).toHaveLength(AGENTS.length)
  })

  it('leaves out a count that would run into its neighbor’s', () => {
    // Two hours a few px apart on the same side: the second keeps its mark and drops its number.
    const near = [1, 2, 3].map((h) => ({ bucketStart: T0 + h * HOUR, startedAt: T0 + h * HOUR, subAgentIds: [`a-1-${String(h - 1)}`], subAgentCount: h }))
    const f = frame({ ...DATA, groups: near })
    expect(f.glyphs).toHaveLength(3)
    const [first, , third] = f.glyphs
    expect(first?.label).not.toBeNull()
    expect((third?.x ?? 0) - (first?.x ?? 0)).toBeLessThan(20)
    expect(third?.label).toBeNull()
  })

  it('finds the glyph under the pointer', () => {
    const f = frame()
    const g = f.glyphs[1]
    expect(glyphAt(f, (g?.x ?? 0) + 3, g?.y ?? 0)).toBe(g?.bucket)
    expect(glyphAt(f, (g?.x ?? 0) + 40, g?.y ?? 0)).toBeNull()
  })
})

describe('the fold', () => {
  it('opens hours one by one, opens and folds them all, and folds again for a new run', () => {
    const c = new RecordController()
    const seen: string[] = []
    c.subscribe((change) => {
      if (change.what === 'groups') seen.push('groups')
    })
    c.openHour(5)
    c.openHour(5)
    expect([...c.fold.hours]).toEqual([5])
    expect(seen).toHaveLength(1)
    c.toggleAllHours()
    expect(c.fold.all).toBe(true)
    c.toggleAllHours()
    expect(c.fold).toEqual({ all: false, hours: new Set() })
    c.setGrouped(true)
    expect(c.grouped).toBe(true)
    c.openHour(5)
    c.reset()
    expect(c.fold.hours.size).toBe(0)
    expect(c.grouped).toBe(false)
  })
})
