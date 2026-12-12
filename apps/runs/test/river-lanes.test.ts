// Sub-agents on the river: lanes, gray stems, spawn dots and the faint stream. Every run here is made up.

import { describe, expect, it } from 'vitest'

import { WHOLE, zoomed } from '../src/river/axis'
import { agentNames, dotAt, riverFrame, riverLayout, streamY } from '../src/river/model'
import type { RiverData, RiverFrame, RiverStep, RiverSubAgent } from '../src/river/model'

const SEC = 1000
const MIN = 60 * SEC
const T0 = Date.UTC(2026, 10, 20, 21, 0)
const m = (n: number): number => T0 + n * MIN
const SIZE = { width: 1400, height: 300 }
const OPTS = { measure: (text: string): number => text.length * 7, timeZone: 'UTC' }

let seq = 0
function step(t: number, category: RiverStep['category'] = 'Read', agent: string | null = null, id?: string): RiverStep {
  seq += 1
  return { id: id ?? `s-${String(seq)}`, sequenceIndex: seq, category, startedAt: t, tokens: 25_000, agent }
}

function sub(id: string, from: number, to: number, lane: number, more: Partial<RiverSubAgent> = {}): RiverSubAgent {
  return { id, parentId: null, spawnStepId: `spawn-${id}`, agentType: null, startedAt: from, endedAt: to, stepCount: 2, blocking: false, lane, ...more }
}

/** An hour: sub-agent A blocks from minute 10 to 20; sub-agent B runs beside the main agent from 40 to 50. */
function run(extra: { readonly subAgents?: readonly RiverSubAgent[]; readonly steps?: readonly RiverStep[] } = {}): RiverData {
  seq = 0
  const steps = [
    step(m(1)),
    step(m(10), 'Agent', null, 'spawn-a'),
    step(m(12), 'Command', 'a'),
    step(m(18), 'Edit', 'a'),
    step(m(30), 'Web'),
    step(m(40), 'Agent', null, 'spawn-b'),
    step(m(42), 'Read', 'b'),
    step(m(45), 'Edit'),
    step(m(48), 'Web', 'b'),
    step(m(59)),
    ...(extra.steps ?? []),
  ].sort((x, y) => x.startedAt - y.startedAt)
  return {
    start: T0,
    end: m(60),
    mode: 'short',
    steps,
    waits: [],
    idleGaps: [],
    subAgents: [sub('a', m(10), m(20), -1, { blocking: true }), sub('b', m(40), m(50), 1), ...(extra.subAgents ?? [])],
  }
}

const frameOf = (data: RiverData, view = WHOLE, size = SIZE): RiverFrame => riverFrame(riverLayout(data, size.width), view, size, OPTS)
const xAt = (f: RiverFrame, t: number): number => f.left + ((t - T0) / (60 * MIN)) * f.plotWidth
const dotOf = (data: RiverData, f: RiverFrame, id: string) => f.dots.find((d) => data.steps[d.index]?.id === id)

describe('sub-agent lanes', () => {
  const data = run()
  const f = frameOf(data)

  it('keeps the main stream straight and puts each sub-agent’s steps on its own lane, above or below', () => {
    expect(dotOf(data, f, 's-1')?.y).toBe(f.y0)
    const a = dotOf(data, f, 's-3')
    const b = dotOf(data, f, 's-7')
    expect(a?.y).toBeLessThan(f.y0)
    expect(b?.y).toBeGreaterThan(f.y0)
    expect(f.lanes.map((l) => l.id)).toEqual(['a', 'b'])
    expect(f.lanes[0]?.y).toBe(a?.y)
    expect(f.lanes[1]?.y).toBe(b?.y)
  })

  it('draws each lane from its spawn dot to the sub-agent’s end, joined to the stream', () => {
    const [a] = f.lanes
    expect(a?.x0).toBeCloseTo(dotOf(data, f, 'spawn-a')?.x ?? -1)
    expect(a?.x1).toBeCloseTo(xAt(f, m(20)))
    expect(a?.fromY).toBe(f.y0)
    expect(a?.faint).toBe(false)
    expect(f.spawns).toEqual([])
  })

  it('marks the start itself when the log gives no spawn step', () => {
    const lone = run({ subAgents: [sub('c', m(52), m(55), -1, { spawnStepId: null })] })
    const g = frameOf(lone)
    expect(g.spawns).toHaveLength(1)
    expect(g.spawns[0]?.x).toBeCloseTo(xAt(g, m(52)))
    expect(g.spawns[0]?.y).toBe(g.y0)
  })

  it('goes faint exactly across the blocking sub-agent, and stays solid under the other', () => {
    const faint = f.segments.filter((s) => s.kind === 'faint')
    expect(faint).toHaveLength(1)
    expect(faint[0]?.x0).toBeCloseTo(xAt(f, m(10)))
    expect(faint[0]?.x1).toBeCloseTo(xAt(f, m(20)))
    const underB = f.segments.find((s) => s.x0 <= xAt(f, m(45)) && s.x1 >= xAt(f, m(45)))
    expect(underB?.kind).toBe('stream')
    // The axis is never faint.
    expect(f.axisSegments.every((s) => s.kind === 'stream')).toBe(true)
  })

  it('names a lane with its agent type, else a letter in start order, when the lane is wide enough', () => {
    const typed = run({ subAgents: [sub('c', m(52), m(59), -1, { agentType: 'Explore', stepCount: 7 })] })
    const names = agentNames(typed.subAgents ?? [])
    expect([names.get('a'), names.get('b'), names.get('c')]).toEqual(['sub-agent A', 'sub-agent B', 'Explore'])
    const g = frameOf(typed)
    expect(g.laneLabels.map((l) => l.text)).toContain('sub-agent A · 2 steps')
    expect(g.laneLabels.map((l) => l.text)).toContain('Explore · 7 steps')
    // Squeezed into a narrow window, no lane holds its name.
    expect(frameOf(typed, WHOLE, { width: 90, height: 300 }).laneLabels).toEqual([])
  })

  it('lets a name run past a short lane into the clear, and shortens it where another lane starts', () => {
    const size = { width: 700, height: 300 }
    const alone = frameOf(run(), WHOLE, size)
    const [a] = alone.lanes
    const name = alone.laneLabels.find((l) => l.id === 'a')
    expect(name?.text).toBe('sub-agent A · 2 steps')
    expect((name?.x ?? 0) + OPTS.measure(name?.text ?? '')).toBeGreaterThan(a?.x1 ?? 0)
    const crowded = frameOf(run({ subAgents: [sub('c', m(22), m(23), -1)] }), WHOLE, size)
    expect(crowded.laneLabels.find((l) => l.id === 'a')?.text).toBe('2 steps')
  })

  it('hangs a sub-agent’s own sub-agent from its parent’s lane, and leaves the stream solid under it', () => {
    const nested = run({
      subAgents: [sub('g', m(43), m(47), 2, { parentId: 'b', spawnStepId: 'spawn-g', blocking: true })],
      steps: [step(m(43), 'Agent', 'b', 'spawn-g'), step(m(44), 'Read', 'g')],
    })
    const g = frameOf(nested)
    const lane = g.lanes.find((l) => l.id === 'g')
    expect(lane?.fromY).toBe(g.lanes.find((l) => l.id === 'b')?.y)
    expect(g.segments.filter((s) => s.kind === 'faint')).toHaveLength(1)
  })

  it('stacks lanes past eight a side faint on the outer lane, and says so', () => {
    const many = Array.from({ length: 10 }, (_, i) => sub(`up${String(i)}`, m(52), m(55), -(i + 2), { spawnStepId: null }))
    const g = frameOf(run({ subAgents: many }))
    const outer = g.lanes.filter((l) => l.faint)
    expect(outer).toHaveLength(3)
    const eighth = g.lanes.find((l) => l.id === 'up6')
    for (const l of outer) expect(l.y).toBe(eighth?.y)
    expect(g.laneNote).toBe('11 lanes on one side at peak; lanes past 8 are drawn faint on the outer lane')
    expect(f.laneNote).toBeNull()
  })

  it('keeps every lane inside the band, clear of the legend and the axis', () => {
    const many = Array.from({ length: 12 }, (_, i) => sub(`l${String(i)}`, m(52), m(55), (i % 2 === 0 ? -1 : 1) * (Math.floor(i / 2) + 2), { spawnStepId: null }))
    const g = frameOf(run({ subAgents: many }), WHOLE, { width: 1400, height: 240 })
    for (const l of g.lanes) {
      expect(l.y).toBeGreaterThanOrEqual(34)
      expect(l.y).toBeLessThan(g.axisY)
    }
    expect(g.y0).toBe(streamY(240))
  })

  it('finds a lane’s dot under the pointer, and drops lanes out of view', () => {
    const b = dotOf(data, f, 's-7')
    expect(dotAt(f, b?.x ?? 0, b?.y ?? 0)?.index).toBe(b?.index)
    const early = frameOf(data, zoomed(WHOLE, 0, 4))
    expect(early.lanes.map((l) => l.id)).toEqual(['a'])
  })
})
