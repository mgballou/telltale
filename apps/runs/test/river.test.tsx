// @vitest-environment jsdom
// `River` in jsdom over a scripted reader client, with a recording 2D context and a hand-run
// requestAnimationFrame. The real check is `node scripts/app-check.mjs river` against the built
// Windows app. Every run here is made up.

import { dollars, duration, instant, PRICES_VERSION, runId, sessionId, stepId } from 'agent-logs'
import type { Run, Session, Step, SubAgent, ToolCategory } from 'agent-logs'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RecordController } from '../src/record/controller'
import { StepDetail } from '../src/record/step-detail'
import { StepTable } from '../src/record/step-table'
import type { ReaderClient, ReaderEvent, RecordRow, RecordStepsRequest, RecordView, Reply, StepPage, StepRow } from '../src/reader/api'
import { WHOLE_RUN_PAGES, PAGE_ROWS } from '../src/river/river-data'
import { uOf } from '../src/river/axis'
import { River, RIVER_EMPTY_TEXT, RIVER_LOADING_TEXT } from '../src/river/river'
import { RiverScene, readRiverPalette } from '../src/river/river-scene'
import type { RiverState } from '../src/river/river-scene'

const W = 1200
const H = 260
const SEC = 1000
const MIN = 60 * SEC
const T0 = Date.UTC(2026, 10, 20, 21, 39)
const ROOT = 'root-1'

let rafQueue = new Map<number, FrameRequestCallback>()
let nextRaf = 1
let clock = 1000
const strokes: { dash: number[]; color: string }[] = []

function runFrames(limit = 20): void {
  for (let i = 0; i < limit && rafQueue.size > 0; i += 1) {
    const due = [...rafQueue.values()]
    rafQueue = new Map()
    clock += 16
    for (const callback of due) callback(clock)
  }
}

const noDraw = (): undefined => undefined

function fakeContext(): CanvasRenderingContext2D {
  let dash: number[] = []
  const ctx = {
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    setTransform: noDraw,
    clearRect: noDraw,
    beginPath: noDraw,
    moveTo: noDraw,
    lineTo: noDraw,
    arc: noDraw,
    fill: noDraw,
    stroke() {
      strokes.push({ dash: [...dash], color: ctx.strokeStyle })
    },
    setLineDash(d: number[]) {
      dash = d
    },
    fillText: noDraw,
    fillRect: noDraw,
    strokeRect: noDraw,
    measureText: (text: string) => ({ width: text.length * 7 }),
  }
  return ctx as unknown as CanvasRenderingContext2D
}

const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

/** Lets microtasks run, then frames, then microtasks again, so the scene's state lands. */
async function settle(): Promise<void> {
  await flush()
  act(() => {
    runFrames()
  })
  await flush()
}

beforeEach(() => {
  performance.clearMarks('runs:river-frame')
  rafQueue = new Map()
  nextRaf = 1
  clock = 1000
  strokes.length = 0
  vi.spyOn(performance, 'now').mockImplementation(() => clock)
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextRaf++
    rafQueue.set(id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    rafQueue.delete(id)
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {
        // Sizes are fixed in these tests.
      }
      disconnect(): void {
        // Nothing to let go of.
      }
    },
  )
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => fakeContext())
  vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockReturnValue(W)
  vi.spyOn(HTMLCanvasElement.prototype, 'clientHeight', 'get').mockReturnValue(H)
  vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, right: W, bottom: H, width: W, height: H, x: 0, y: 0, toJSON: () => ({}) })
  HTMLCanvasElement.prototype.setPointerCapture = noDraw
  HTMLCanvasElement.prototype.hasPointerCapture = () => false
  HTMLCanvasElement.prototype.releasePointerCapture = noDraw
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  performance.clearMarks()
})

const PRICED = { kind: 'priced', dollars: dollars(0.012), priceTableVersion: PRICES_VERSION } as const
let seq = 0

function stepRow(t: number, category: ToolCategory = 'Read', session = ROOT, measured = true): RecordRow {
  seq += 1
  const step = {
    id: stepId(`s-${String(seq)}`),
    callId: `c-${String(seq)}`,
    apiCallId: `a-${String(seq)}`,
    sessionId: sessionId(session),
    sequenceIndex: seq,
    rawToolName: category,
    startedAt: instant(t),
    endedAt: null,
    duration: null,
    isError: false,
    filesTouched: [],
    summary: `read src/invoices/file-${String(seq)}.ts`,
    tokenShare: measured ? { kind: 'measured', tokens: { input: 1, output: 1, cacheRead: 25_000, cacheWrite5m: 0, cacheWrite1h: 0 } } : { kind: 'unmeasured', why: 'the API call carried no usage' },
    tokenShareTotal: measured ? 25_002 : 0,
    costShare: measured ? PRICED : { kind: 'unmeasured', priceTableVersion: PRICES_VERSION, why: 'no usage' },
    category,
  }
  return { kind: 'step', step: step as unknown as StepRow }
}

const waitRow = (id: string, a: number, b: number): RecordRow => ({ kind: 'wait', wait: { id, runId: runId('claude_code:run-1'), turnId: 't', startedAt: instant(a), endedAt: instant(b), duration: duration(b - a) } })

/** A blocking sub-agent of the root's, in minutes after the start, on the first lane above. */
const agent = (id: string, from: number, to: number): SubAgent =>
  ({ id: sessionId(id), parentSessionId: sessionId(ROOT), spawnStepId: null, agentType: null, startedAt: instant(T0 + from * MIN), endedAt: instant(T0 + to * MIN), stepCount: 1, blocking: true, lane: -1 }) as unknown as SubAgent

interface ViewOptions {
  readonly rows?: readonly RecordRow[]
  readonly stepCount?: number
  readonly nextCursor?: string | null
  readonly totalInWindow?: number
  readonly subAgents?: readonly SubAgent[]
  readonly mode?: 'short' | 'long'
  readonly groups?: RecordView['subAgentGroups']
  readonly id?: string
  /** The run's length in minutes; 72 when not given. */
  readonly endMin?: number
}

/** A 72-minute run: steps every 2 minutes, one wait at 21:59 for 1m 12s, idle 22:20 to 22:38. */
function viewOf(o: ViewOptions = {}): RecordView {
  seq = 0
  const rows =
    o.rows ??
    [
      ...[0, 2, 4, 6, 8, 10, 12, 14, 16, 18].map((m) => stepRow(T0 + (m + 1) * MIN, (['Read', 'Command', 'Edit', 'Web'] as const)[(m / 2) % 4])),
      waitRow('w-1', T0 + 20 * MIN, T0 + 21 * MIN + 12 * SEC),
      ...[22, 24, 26, 28, 30, 32, 34, 36, 38, 40].map((m) => stepRow(T0 + m * MIN, 'Edit')),
      stepRow(T0 + 41 * MIN, 'Read', 'sub-1'),
      ...[60, 62, 64, 66, 68, 70].map((m) => stepRow(T0 + m * MIN, 'Command')),
    ]
  const stepCount = o.stepCount ?? rows.filter((r) => r.kind === 'step').length
  const run = {
    id: runId(o.id ?? 'claude_code:run-1'),
    rootSession: { id: sessionId(ROOT) } as unknown as Session,
    startedAt: instant(T0),
    endedAt: instant(T0 + (o.endMin ?? 72) * MIN),
    stepCount,
    waitCount: rows.filter((r) => r.kind === 'wait').length,
  } as unknown as Run
  return {
    run,
    playbackMode: o.mode ?? 'short',
    subAgents: o.subAgents ?? [],
    subAgentGroups: o.groups ?? [],
    waits: rows.flatMap((r) => (r.kind === 'wait' ? [r.wait] : [])),
    failures: { byCategory: { Read: 0, Command: 0, Edit: 0, Web: 0, Agent: 0, Other: 0 }, steps: [], withoutResult: 0 },
    limitStops: { stops: [], unknown: null },
    idleGaps: o.rows === undefined ? [{ id: 'g-1', runId: run.id, startedAt: instant(T0 + 42 * MIN), endedAt: instant(T0 + 60 * MIN), duration: duration(18 * MIN), includesWait: false }] : [],
    firstPage: { runId: run.id, window: null, rows, totalInWindow: o.totalInWindow ?? rows.length, nextCursor: o.nextCursor ?? null },
  } as unknown as RecordView
}

function scripted(pages: (req: RecordStepsRequest) => Reply<StepPage> | Promise<Reply<StepPage>>): { client: ReaderClient; asked: RecordStepsRequest[] } {
  const asked: RecordStepsRequest[] = []
  const client = {
    getRecordSteps: (req: RecordStepsRequest) => {
      asked.push(req)
      return Promise.resolve(pages(req))
    },
    subscribe: () => noDraw,
  } as unknown as ReaderClient
  return { client, asked }
}

const stateOf = (): RiverState => JSON.parse(screen.getByTestId('river').dataset['state'] ?? '{}') as RiverState
const frameMarks = (): Record<string, unknown>[] => {
  const marks = (performance.getEntriesByName('runs:river-frame') as PerformanceMark[]).map((m) => m.detail as Record<string, unknown>)
  performance.clearMarks('runs:river-frame')
  return marks
}

function pointer(canvas: HTMLElement, type: string, x: number, y: number, more: Record<string, number> = {}): void {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y })
  for (const [k, v] of Object.entries(more)) Object.defineProperty(event, k, { value: v })
  canvas.dispatchEvent(event)
}

describe('River', () => {
  it('reads Loading until the reply comes', async () => {
    render(<River client={null} view={null} />)
    await settle()
    expect(screen.getByTestId('river-loading').textContent).toBe(RIVER_LOADING_TEXT)
    expect(screen.getByTestId('river').dataset['status']).toBe('loading')
  })

  it('draws the main stream only, each wait as a dashed gap and each idle gap as a break, under the tool legend', async () => {
    render(<River client={null} view={viewOf()} />)
    await settle()
    const s = stateOf()
    expect(s.steps).toBe(26)
    expect(s.dots).toBe(26)
    expect(s.waitGaps).toBe(1)
    expect(s.breaks).toBe(1)
    expect(s.idleGaps).toBe(1)
    expect(screen.getByTestId('river').dataset['status']).toBe('ready')
    expect(screen.getByRole('application', { name: 'Run timeline' })).toBeTruthy()
    const legend = screen.getByRole('list', { name: 'River legend' })
    expect(within(legend).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Read', 'Command', 'Edit', 'Web', 'Sub-agent start', 'Other', 'Wait'])
    // The wait's dashes are [5, 4] in the wait color.
    expect(strokes.some((st) => st.dash.join(',') === '5,4' && st.color.toUpperCase() === '#F87171')).toBe(true)
    const [mark] = frameMarks()
    expect(mark?.['dots']).toBe(26)
    expect(mark?.['stepCount']).toBe(27)
    const breaks = mark?.['breaks'] as { stream: { x0: number; x1: number }; axis: { x0: number; x1: number } }[]
    expect(breaks[0]?.stream).toEqual(breaks[0]?.axis)
    expect((breaks[0]?.stream.x1 ?? 0) - (breaks[0]?.stream.x0 ?? 0)).toBeCloseTo(26, 1)
  })

  it('shows the straight baseline and says so for a run with no tool calls', async () => {
    render(<River client={null} view={viewOf({ rows: [] })} />)
    await settle()
    expect(screen.getByTestId('river-empty').textContent).toBe(RIVER_EMPTY_TEXT)
    expect(stateOf().dots).toBe(0)
    expect(screen.getByTestId('river').dataset['status']).toBe('empty')
  })

  it('draws a step with unmeasured tokens at 2.5 px', async () => {
    seq = 0
    render(<River client={null} view={viewOf({ rows: [stepRow(T0 + MIN), stepRow(T0 + 2 * MIN, 'Edit', ROOT, false)] })} />)
    await settle()
    const [mark] = frameMarks()
    expect(mark?.['dotR']).toContain(2.5)
    expect(mark?.['unmeasured']).toBe(1)
  })

  it('shows a run’s failure as a quiet strip: the header holds the alert', async () => {
    render(<River client={null} view={null} error="Could not open this run: gone" />)
    await settle()
    expect(screen.getByTestId('river-error').textContent).toBe('Could not open this run: gone')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByTestId('river-loading')).toBeNull()
  })

  it('pages the rest of a run of three pages or fewer, through every session, from the first page’s cursor', async () => {
    const first = viewOf({ nextCursor: 'c-1', totalInWindow: 2_500 })
    seq = 100
    const more = [stepRow(T0 + 71 * MIN, 'Web')]
    const { client, asked } = scripted(() => ({ ok: true, value: { runId: first.run.id, window: null, rows: more, totalInWindow: 2_500, nextCursor: null }, meta: { indexVersion: 1, scanning: false, elapsed: duration(1) } }))
    render(<River client={client} view={first} />)
    await settle()
    await settle()
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ window: null, sessionIds: null, cursor: 'c-1', limit: PAGE_ROWS })
    expect(stateOf().steps).toBe(27)
    expect(stateOf().complete).toBe(true)
  })

  it('pages a larger run’s main stream alone, and keeps what it drew when a page fails', async () => {
    const first = viewOf({ nextCursor: 'c-1', totalInWindow: PAGE_ROWS * WHOLE_RUN_PAGES + 1 })
    const { client, asked } = scripted(() => ({ ok: false, error: { kind: 'not-found', what: 'run', id: 'x' } as never }))
    render(<River client={client} view={first} />)
    await settle()
    await settle()
    expect(asked[0]).toMatchObject({ sessionIds: [ROOT], cursor: null })
    expect(screen.getByRole('alert').textContent).toContain('not-found')
    expect(stateOf().dots).toBe(26)
  })

  it('draws a sub-agent on its lane, faint under it, from the reply’s sub-agents', async () => {
    render(<River client={null} view={viewOf({ subAgents: [agent('sub-1', 40, 44)] })} />)
    await settle()
    const s = stateOf()
    expect(s.steps).toBe(27)
    expect(s.dots).toBe(27)
    expect([s.lanesAbove, s.lanesBelow]).toEqual([1, 0])
    expect(s.faintStretches).toBe(1)
  })

  it('pages a larger run’s main stream, then its lanes’ sessions, once each', async () => {
    const first = viewOf({ nextCursor: 'c-1', totalInWindow: PAGE_ROWS * WHOLE_RUN_PAGES + 1, subAgents: [agent('sub-2', 40, 44)] })
    const root = first.firstPage.rows.filter((r) => r.kind === 'step' && r.step.sessionId === sessionId(ROOT))
    seq = 200
    const lane = [stepRow(T0 + 41 * MIN, 'Edit', 'sub-2')]
    const { client, asked } = scripted((req) => {
      const rows = req.sessionIds?.[0] === sessionId(ROOT) ? root : lane
      return { ok: true, value: { runId: first.run.id, window: null, rows, totalInWindow: rows.length, nextCursor: null }, meta: { indexVersion: 1, scanning: false, elapsed: duration(1) } }
    })
    render(<River client={client} view={first} />)
    await settle()
    await settle()
    expect(asked.map((a) => a.sessionIds)).toEqual([[ROOT], ['sub-2']])
    expect(stateOf().complete).toBe(true)
    expect(stateOf().dots).toBe(27)
    expect(stateOf().lanesAbove).toBe(1)
  })

  it('asks a grouped run for its main stream alone, and for a lane’s steps once its hour is opened', async () => {
    // A two-second sub-agent in a 72-minute run is far under 4 px wide.
    const small = { ...agent('sub-2', 40, 44), endedAt: instant(T0 + 40 * MIN + 2 * SEC) }
    const groups = [{ bucketStart: instant(T0), startedAt: small.startedAt, endedAt: small.endedAt, subAgentCount: 1, stepCount: 1, subAgentIds: [small.id] }]
    const first = viewOf({ mode: 'long', nextCursor: 'c-1', totalInWindow: 1500, subAgents: [small], groups })
    const root = first.firstPage.rows.filter((r) => r.kind === 'step' && r.step.sessionId === sessionId(ROOT))
    seq = 200
    const lane = [stepRow(T0 + 40 * MIN + SEC, 'Edit', 'sub-2')]
    const { client, asked } = scripted((req) => {
      const rows = req.sessionIds?.[0] === sessionId(ROOT) ? root : lane
      return { ok: true, value: { runId: first.run.id, window: null, rows, totalInWindow: rows.length, nextCursor: null }, meta: { indexVersion: 1, scanning: false, elapsed: duration(1) } }
    })
    const controller = new RecordController()
    render(<River client={client} view={first} controller={controller} />)
    // A frame first, which reports the lanes drawn; then past the wait for them to settle.
    const wait = async (): Promise<void> => {
      await settle()
      await act(async () => {
        await new Promise((done) => setTimeout(done, 200))
      })
      await settle()
    }
    await wait()
    expect(asked.map((a) => a.sessionIds)).toEqual([[ROOT]])
    expect(stateOf().glyphs.map((g) => g.count)).toEqual([1])
    expect(stateOf().lanesAbove).toBe(0)
    const [glyph] = stateOf().glyphs
    const canvas = screen.getByTestId('river-canvas')
    act(() => {
      pointer(canvas, 'pointerdown', glyph?.x ?? 0, glyph?.y ?? 0, { button: 0, pointerId: 1 })
      pointer(canvas, 'pointerup', glyph?.x ?? 0, glyph?.y ?? 0, { button: 0, pointerId: 1 })
    })
    await wait()
    expect(asked.map((a) => a.sessionIds)).toEqual([[ROOT], ['sub-2']])
    expect(stateOf().glyphs).toEqual([])
    expect(stateOf().lanesAbove).toBe(1)
  })

  it('scrubbing into a folded lane keeps its position and selects the latest loaded step across streams', async () => {
    const small = { ...agent('sub-2', 40, 44), endedAt: instant(T0 + 40 * MIN + 4 * SEC) }
    const groups = [{ bucketStart: instant(T0 + 40 * MIN), startedAt: small.startedAt, endedAt: small.endedAt, subAgentCount: 1, stepCount: 1, subAgentIds: [small.id] }]
    const first = viewOf({ mode: 'long', rows: [stepRow(T0 + 40 * MIN + 500), stepRow(T0 + 40 * MIN + 1500)], nextCursor: 'c-1', totalInWindow: 1500, subAgents: [small], groups })
    const root = first.firstPage.rows
    seq = 200
    const lane = [stepRow(T0 + 40 * MIN + SEC, 'Edit', 'sub-2')]
    const laneId = lane[0]?.kind === 'step' ? lane[0].step.id : ''
    const { client, asked } = scripted((req) => {
      const rows = req.sessionIds?.[0] === sessionId(ROOT) ? root : lane
      return { ok: true, value: { runId: first.run.id, window: null, rows, totalInWindow: rows.length, nextCursor: null }, meta: { indexVersion: 1, scanning: false, elapsed: duration(1) } }
    })
    const controller = new RecordController()
    render(<River client={client} view={first} controller={controller} />)
    await settle()
    const axis = controller.axis
    expect(axis).not.toBeNull()
    if (axis === null) throw new Error('The river has no axis')
    act(() => {
      controller.seekU(uOf(axis, T0 + 40 * MIN + 2 * SEC))
    })
    const scrubbedAt = controller.playhead?.time
    expect(scrubbedAt).toBeGreaterThan(T0 + 40 * MIN + SEC)
    const wait = async (): Promise<void> => {
      await settle()
      await act(async () => {
        await new Promise((done) => setTimeout(done, 200))
      })
      await settle()
    }
    await wait()
    expect(asked.map((a) => a.sessionIds)).toEqual([[ROOT], ['sub-2']])
    const latestMain = root[1]
    if (latestMain?.kind !== 'step') throw new Error('The main stream has no latest step')
    expect(laneId).not.toBe(controller.selection?.id)
    expect(controller.selection?.id).toBe(latestMain.step.id)
    expect(stateOf().selected).toBe(latestMain.step.id)
    expect(controller.playhead?.time).toBe(scrubbedAt)
    expect(stateOf().lanesAbove).toBe(1)
  })

  it('keeps a newer table selection when a folded lane page arrives', async () => {
    const small = { ...agent('sub-2', 40, 44), endedAt: instant(T0 + 40 * MIN + 4 * SEC) }
    const groups = [{ bucketStart: instant(T0 + 40 * MIN), startedAt: small.startedAt, endedAt: small.endedAt, subAgentCount: 1, stepCount: 1, subAgentIds: [small.id] }]
    const first = viewOf({ mode: 'long', rows: [stepRow(T0 + 40 * MIN + 500), stepRow(T0 + 40 * MIN + 1500)], nextCursor: 'c-1', totalInWindow: 1500, subAgents: [small], groups })
    const root = first.firstPage.rows
    let sendLane: ((reply: Reply<StepPage>) => void) | undefined
    const { client, asked } = scripted((req) => req.sessionIds?.[0] === sessionId(ROOT)
      ? { ok: true, value: { runId: first.run.id, window: null, rows: root, totalInWindow: root.length, nextCursor: null }, meta: { indexVersion: 1, scanning: false, elapsed: duration(1) } }
      : new Promise<Reply<StepPage>>((resolve) => { sendLane = resolve }))
    const controller = new RecordController()
    render(<River client={client} view={first} controller={controller} />)
    await settle()
    const axis = controller.axis
    if (axis === null) throw new Error('The river has no axis')
    act(() => { controller.seekU(uOf(axis, T0 + 40 * MIN + 2 * SEC)) })
    await settle()
    await act(async () => { await new Promise((done) => setTimeout(done, 200)) })
    await settle()
    expect(sendLane).toBeTypeOf('function')
    const picked = root[0]
    if (picked?.kind !== 'step') throw new Error('The main stream has no table row')
    act(() => { controller.select({ kind: 'step', id: picked.step.id, at: picked.step.startedAt, sequenceIndex: picked.step.sequenceIndex }, 'table') })
    const lane = [stepRow(T0 + 40 * MIN + SEC, 'Edit', 'sub-2')]
    sendLane?.({ ok: true, value: { runId: first.run.id, window: null, rows: lane, totalInWindow: lane.length, nextCursor: null }, meta: { indexVersion: 1, scanning: false, elapsed: duration(1) } })
    await settle()
    expect(asked.map((a) => a.sessionIds)).toEqual([[ROOT], ['sub-2']])
    expect(controller.selection?.id).toBe(picked.step.id)
    expect(stateOf().selected).toBe(picked.step.id)
  })

  it('opens the folded lane reached by playback and leaves an unrelated lane unloaded', async () => {
    const firstAgent = { ...agent('sub-2', 40, 44), endedAt: instant(T0 + 40 * MIN + 2 * SEC) }
    const otherAgent = { ...agent('sub-3', 60, 64), endedAt: instant(T0 + 60 * MIN + 2 * SEC) }
    const groups = [
      { bucketStart: instant(T0 + 40 * MIN), startedAt: firstAgent.startedAt, endedAt: firstAgent.endedAt, subAgentCount: 1, stepCount: 1, subAgentIds: [firstAgent.id] },
      { bucketStart: instant(T0 + 60 * MIN), startedAt: otherAgent.startedAt, endedAt: otherAgent.endedAt, subAgentCount: 1, stepCount: 1, subAgentIds: [otherAgent.id] },
    ]
    const first = viewOf({ mode: 'long', rows: [stepRow(T0 + MIN)], nextCursor: 'c-1', totalInWindow: 1500, subAgents: [firstAgent, otherAgent], groups })
    const root = first.firstPage.rows
    seq = 200
    const lane = [stepRow(T0 + 40 * MIN + SEC, 'Edit', 'sub-2')]
    const laneId = lane[0]?.kind === 'step' ? lane[0].step.id : ''
    const { client, asked } = scripted((req) => {
      const rows = req.sessionIds?.[0] === sessionId(ROOT) ? root : lane
      return { ok: true, value: { runId: first.run.id, window: null, rows, totalInWindow: rows.length, nextCursor: null }, meta: { indexVersion: 1, scanning: false, elapsed: duration(1) } }
    })
    const controller = new RecordController()
    render(<River client={client} view={first} controller={controller} />)
    await settle()
    expect(controller.grouped).toBe(true)
    controller.speed = 8
    act(() => { controller.play() })
    act(() => {
      for (let i = 0; i < 100 && (controller.playhead?.time ?? 0) <= T0 + 42 * MIN; i += 1) {
        const due = [...rafQueue.values()]
        rafQueue = new Map()
        clock += 100
        for (const callback of due) callback(clock)
      }
      controller.pause()
    })
    const reached = controller.playhead?.time ?? T0
    expect(reached).toBeGreaterThan(T0 + 41 * MIN)
    await settle()
    await act(async () => { await new Promise((done) => setTimeout(done, 200)) })
    await settle()
    expect(asked.map((a) => a.sessionIds)).toEqual([[ROOT], ['sub-2']])
    expect(controller.selection?.id).toBe(laneId)
    expect(stateOf().selected).toBe(laneId)
    expect(stateOf().lanesAbove).toBe(1)
  })

  it('says how much of a large run is read while it opens, and only this run’s', () => {
    let tell: (event: ReaderEvent) => void = () => undefined
    const client = {
      subscribe: (handler: (event: ReaderEvent) => void) => {
        tell = handler
        return () => undefined
      },
    } as unknown as ReaderClient
    render(<River client={client} view={null} runId="claude_code:run-1" />)
    const loading = (): string => screen.getByTestId('river-loading').textContent
    act(() => {
      tell({ kind: 'record-progress', runId: runId('claude_code:run-2'), bytesDone: 1, bytesTotal: 2 })
    })
    expect(loading()).toBe(RIVER_LOADING_TEXT)
    act(() => {
      tell({ kind: 'record-progress', runId: runId('claude_code:run-1'), bytesDone: 41_200_000, bytesTotal: 96_000_000 })
    })
    expect(loading()).toBe(`${RIVER_LOADING_TEXT} 41.2 of 96.0 MB read`)
  })

  it('keeps the selected step when the next page is appended', async () => {
    const first = viewOf({ nextCursor: 'c-1', totalInWindow: 2_500 })
    seq = 100
    const more = [stepRow(T0 + 71 * MIN, 'Web')]
    const { client } = scripted(() => ({ ok: true, value: { runId: first.run.id, window: null, rows: more, totalInWindow: 2_500, nextCursor: null }, meta: { indexVersion: 1, scanning: false, elapsed: duration(1) } }))
    render(<River client={client} view={first} />)
    const canvas = screen.getByTestId('river-canvas')
    act(() => {
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    await settle()
    expect(stateOf().complete).toBe(true)
    expect(stateOf().steps).toBe(27)
    expect(stateOf().selectedSequence).toBe(3)
  })

  it('moves the selection one step with Left and Right', async () => {
    render(<River client={null} view={viewOf()} />)
    await settle()
    const canvas = screen.getByTestId('river-canvas')
    act(() => {
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    await settle()
    expect(stateOf().selectedSequence).toBe(1)
    act(() => {
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    })
    await settle()
    expect(stateOf().selectedSequence).toBe(2)
  })

  it('selects a wait with a click on its gap, and boxes it', async () => {
    const controller = new RecordController()
    render(<River client={null} view={viewOf()} controller={controller} />)
    await settle()
    const [mark] = frameMarks()
    const [gap] = mark?.['waitGaps'] as { x0: number; x1: number }[]
    const x = ((gap?.x0 ?? 0) + (gap?.x1 ?? 0)) / 2
    const y = stateOf().plot.y0
    act(() => {
      pointer(screen.getByTestId('river-canvas'), 'pointerdown', x, y, { button: 0, pointerId: 1 })
      pointer(screen.getByTestId('river-canvas'), 'pointerup', x, y, { button: 0, pointerId: 1 })
    })
    await settle()
    expect(controller.selection).toMatchObject({ kind: 'wait', id: 'w-1' })
    expect(stateOf().selectedWait).toBe('w-1')
    expect(stateOf().selected).toBeNull()
    expect(stateOf().playheadX).toBeGreaterThan(0)
  })

  it('shows a selection made elsewhere, panning to it, and plays and pauses with Space', async () => {
    const controller = new RecordController()
    render(<River client={null} view={viewOf()} controller={controller} />)
    await settle()
    const canvas = screen.getByTestId('river-canvas')
    act(() => {
      canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -1200, clientX: W - 40, clientY: 100, bubbles: true, cancelable: true }))
    })
    await settle()
    act(() => {
      controller.select({ kind: 'step', id: 's-1', at: T0 + MIN, sequenceIndex: 1 }, 'table')
    })
    await settle()
    expect(stateOf().selected).toBe('s-1')
    expect(stateOf().playheadX).not.toBeNull()
    expect(stateOf().view.startU).toBeLessThan(0.05)
    act(() => {
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
    })
    expect(controller.playing).toBe(true)
    act(() => {
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
    })
    expect(controller.playing).toBe(false)
  })

  it('rings the hovered dot and shows its step card, est. $ first', async () => {
    render(<River client={null} view={viewOf()} />)
    await settle()
    const [mark] = frameMarks()
    const xs = mark?.['dotX'] as number[]
    const s = stateOf()
    const x = xs[3] ?? 0
    act(() => {
      pointer(screen.getByTestId('river-canvas'), 'pointermove', x, s.plot.y0, { buttons: 0 })
    })
    await settle()
    expect(stateOf().hovered).toBe('s-4')
    expect(stateOf().hoverRings).toBe(1)
    const tip = screen.getByTestId('tooltip')
    expect(tip.querySelector('[data-slot="tooltip-cost"]')?.textContent).toBe('Est. $0.012')
    expect(tip.querySelector('[data-slot="tooltip-tokens"]')?.textContent).toBe('25K tok')
    expect(tip.querySelector('[data-part="step"]')?.textContent).toBe('#4')
    expect(tip.querySelector('[data-part="category"]')?.textContent).toBe('Web')
    expect(tip.querySelector('[data-part="time"]')?.textContent).toMatch(/^Nov 2\d \d\d:\d\d:\d\d$/)
    expect(tip.querySelector('[data-part="summary"]')?.textContent).toBe('read src/invoices/file-4.ts')
    act(() => {
      pointer(screen.getByTestId('river-canvas'), 'pointerleave', 0, 0)
    })
    await settle()
    expect(stateOf().hoverRings).toBe(0)
    expect(screen.queryByTestId('tooltip')).toBeNull()
  })

  it('zooms about the pointer and pans with a drag', async () => {
    render(<River client={null} view={viewOf()} />)
    await settle()
    const canvas = screen.getByTestId('river-canvas')
    const before = stateOf()
    const px = before.plot.left + before.plot.width * 0.3
    const uAt = (st: RiverState): number => st.view.startU + ((px - st.plot.left) / st.plot.width) * (st.view.endU - st.view.startU)
    act(() => {
      const wheel = new WheelEvent('wheel', { deltaY: -400, clientX: px, clientY: before.plot.y0, bubbles: true, cancelable: true })
      canvas.dispatchEvent(wheel)
    })
    await settle()
    const zoomedIn = stateOf()
    expect(zoomedIn.view.endU - zoomedIn.view.startU).toBeLessThan(1)
    expect(uAt(zoomedIn)).toBeCloseTo(uAt(before), 9)
    act(() => {
      pointer(canvas, 'pointerdown', 600, 100, { button: 0, pointerId: 1 })
      pointer(canvas, 'pointermove', 500, 100, { buttons: 1 })
      pointer(canvas, 'pointerup', 500, 100, { button: 0, pointerId: 1 })
    })
    await settle()
    const pannedState = stateOf()
    const span = zoomedIn.view.endU - zoomedIn.view.startU
    expect(pannedState.view.startU - zoomedIn.view.startU).toBeCloseTo((100 / zoomedIn.plot.width) * span, 9)
  })

  it('normalizes wheel pixels, lines, and pages', async () => {
    const { rerender } = render(<River client={null} view={viewOf({ id: 'wheel-pixels' })} />)
    await settle()
    const canvas = screen.getByTestId('river-canvas')
    const zoom = (deltaY: number, deltaMode: number) => {
      act(() => {
        canvas.dispatchEvent(new WheelEvent('wheel', { deltaY, deltaMode, clientX: W / 2, clientY: H / 2, bubbles: true, cancelable: true }))
      })
    }
    zoom(-16, WheelEvent.DOM_DELTA_PIXEL)
    await settle()
    const pixelSpan = stateOf().view.endU - stateOf().view.startU
    rerender(<River client={null} view={viewOf({ id: 'wheel-lines' })} />)
    await settle()
    zoom(-1, WheelEvent.DOM_DELTA_LINE)
    await settle()
    const lineSpan = stateOf().view.endU - stateOf().view.startU
    expect(lineSpan).toBeCloseTo(pixelSpan, 10)
    rerender(<River client={null} view={viewOf({ id: 'wheel-pages' })} />)
    await settle()
    zoom(-1, WheelEvent.DOM_DELTA_PAGE)
    await settle()
    const pageSpan = stateOf().view.endU - stateOf().view.startU
    rerender(<River client={null} view={viewOf({ id: 'wheel-page-pixels' })} />)
    await settle()
    zoom(-H, WheelEvent.DOM_DELTA_PIXEL)
    await settle()
    expect(pageSpan).toBeCloseTo(stateOf().view.endU - stateOf().view.startU, 10)
  })

  it('releases a per-dot frame mark on read or after ten redraws', async () => {
    render(<River client={null} view={viewOf()} />)
    await settle()
    const mark = (performance.getEntriesByName('runs:river-frame') as PerformanceMark[])[0]
    expect((mark?.detail as Record<string, unknown> | undefined)?.['dotX']).toHaveLength(26)
    const canvas = screen.getByTestId('river-canvas')
    act(() => {
      for (let i = 0; i < 10; i += 1) {
        canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, clientX: W / 2, clientY: H / 2, bubbles: true, cancelable: true }))
      }
    })
    await settle()
    expect(performance.getEntriesByName('runs:river-frame')).toHaveLength(0)
    expect(stateOf().frames).toBeGreaterThan(1)
  })
})

describe('River, across runs and pages', () => {
  const META = { indexVersion: 1, scanning: false, elapsed: duration(1) }

  it('keeps a new run’s steps when the old run’s page comes back cancelled', async () => {
    const a = viewOf({ id: 'claude_code:run-a', nextCursor: 'c-1', totalInWindow: 2_500 })
    const b = viewOf({ id: 'claude_code:run-b' })
    // The client settles an aborted call as cancelled, as readerClient does.
    const client = {
      getRecordSteps: (_req: RecordStepsRequest, options?: { readonly signal?: AbortSignal }) =>
        new Promise<Reply<StepPage>>((done) => {
          options?.signal?.addEventListener('abort', () => {
            done({ ok: false, error: { kind: 'cancelled' } })
          })
        }),
      subscribe: () => noDraw,
    } as unknown as ReaderClient
    const { rerender } = render(<River client={client} view={a} />)
    await settle()
    rerender(<River client={client} view={b} />)
    await settle()
    await settle()
    expect(screen.getByTestId('river').dataset['status']).toBe('ready')
    expect(stateOf().runId).toBe('claude_code:run-b')
    expect(stateOf().dots).toBe(26)
  })

  it('draws each step once when the main stream is paged again from the top', async () => {
    const first = viewOf({ nextCursor: 'c-1', totalInWindow: PAGE_ROWS * WHOLE_RUN_PAGES + 1 })
    const root = first.firstPage.rows.filter((r) => r.kind === 'step' && r.step.sessionId === sessionId(ROOT))
    seq = 200
    const rows = [...root, stepRow(T0 + 71 * MIN, 'Web')]
    const { client } = scripted(() => ({ ok: true, value: { runId: first.run.id, window: null, rows, totalInWindow: rows.length, nextCursor: null }, meta: META }))
    render(<River client={client} view={first} />)
    await settle()
    await settle()
    expect(stateOf().complete).toBe(true)
    expect(stateOf().steps).toBe(27)
    expect(stateOf().dots).toBe(27)
  })

  it('draws nothing for steps of a sub-agent the reply does not name', async () => {
    seq = 0
    render(<River client={null} view={viewOf({ rows: [stepRow(T0 + MIN, 'Read', 'sub-1'), stepRow(T0 + 2 * MIN, 'Edit', 'sub-1')] })} />)
    await settle()
    expect(stateOf().dots).toBe(0)
    expect(screen.getByTestId('river').dataset['status']).toBe('empty')
    expect(screen.getByTestId('river-empty').textContent).toBe(RIVER_EMPTY_TEXT)
  })

  it('goes back to the whole view on a new run, and keeps the view as more of the same run arrives', async () => {
    const { rerender } = render(<River client={null} view={viewOf()} />)
    await settle()
    const canvas = screen.getByTestId('river-canvas')
    act(() => {
      canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, clientX: 600, clientY: 100, bubbles: true, cancelable: true }))
    })
    await settle()
    const zoomedIn = stateOf().view
    expect(zoomedIn.endU - zoomedIn.startU).toBeLessThan(1)
    rerender(<River client={null} view={{ ...viewOf(), waits: [] }} />)
    await settle()
    expect(stateOf().view).toEqual(zoomedIn)
    rerender(<River client={null} view={viewOf({ id: 'claude_code:run-2' })} />)
    await settle()
    expect(stateOf().view).toEqual({ startU: 0, endU: 1 })
  })

  it('brings the step Left or Right selects into view', async () => {
    render(<River client={null} view={viewOf()} />)
    await settle()
    const [mark] = frameMarks()
    const canvas = screen.getByTestId('river-canvas')
    // Zoom in at the right end, so the first step is out of view.
    act(() => {
      canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: -1200, clientX: W - 40, clientY: 100, bubbles: true, cancelable: true }))
    })
    await settle()
    const before = stateOf()
    const firstU = (mark?.['dotU'] as number[])[0] ?? 0
    expect(firstU).toBeLessThan(before.view.startU)
    act(() => {
      canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    await settle()
    const after = stateOf()
    expect(after.selectedSequence).toBe(1)
    expect(firstU).toBeGreaterThanOrEqual(after.view.startU)
    expect(firstU).toBeLessThanOrEqual(after.view.endU)
    expect(after.view.endU - after.view.startU).toBeCloseTo(before.view.endU - before.view.startU, 12)
  })
})

describe('RiverScene with no 2D context', () => {
  it('throws before it listens to the canvas, so nothing is left attached', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    const canvas = document.createElement('canvas')
    const listen = vi.spyOn(canvas, 'addEventListener')
    expect(() => new RiverScene(canvas, { palette: readRiverPalette(null), controller: new RecordController() })).toThrow()
    expect(listen).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------------------------
// A grouped run with the river, the step table and the step detail on one controller, as the
// record page wires them.

describe('a grouped run across the river, table and detail', () => {
  const ROW = 30
  const TABLE_H = 600

  beforeEach(() => {
    // What the virtualized table needs of a layout engine; the canvas keeps its own mocks above.
    Element.prototype.scrollIntoView = () => undefined
    Element.prototype.scrollTo = () => undefined
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {
          // Sizes are fixed in these tests.
        }
        unobserve(): void {
          // Nothing watched.
        }
        disconnect(): void {
          // Nothing to let go of.
        }
      },
    )
    const height = function (this: Element): number {
      return this.getAttribute('data-slot') === 'table-viewport' ? TABLE_H : ROW
    }
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(height)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(height)
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(820)
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const h = height.call(this)
      return { x: 0, y: 0, top: 0, left: 0, right: 820, bottom: h, width: 820, height: h, toJSON: () => ({}) }
    })
  })

  /** A sub-agent from `from` minutes after the start, for `seconds`. */
  const lasting = (id: string, from: number, seconds: number): SubAgent => ({ ...agent(id, from, from), endedAt: instant(T0 + from * MIN + seconds * SEC) })
  const hour = (bucketMin: number, a: SubAgent) => ({ bucketStart: instant(T0 + bucketMin * MIN), startedAt: a.startedAt, endedAt: a.endedAt, subAgentCount: 1, stepCount: 1, subAgentIds: [a.id] })
  const idAt = (rows: readonly RecordRow[], i: number): string => {
    const row = rows[i]
    if (row === undefined) throw new Error(`No row ${String(i)}`)
    return row.kind === 'step' ? row.step.id : row.wait.id
  }

  interface Fixture {
    readonly rows: readonly RecordRow[]
    readonly agents: readonly SubAgent[]
    readonly groups: RecordView['subAgentGroups']
    /** Holds back each lane's reply until the test sends it. */
    readonly held?: boolean
  }

  async function open(f: Fixture) {
    const view = {
      ...viewOf({ mode: 'long', endMin: 180, rows: f.rows, nextCursor: 'c-1', subAgents: f.agents, groups: f.groups }),
      turns: [],
    } as unknown as RecordView
    const send: (() => void)[] = []
    const lanes: string[] = []
    const page = (rows: readonly RecordRow[]): Reply<StepPage> => ({ ok: true, value: { runId: view.run.id, window: null, rows, totalInWindow: rows.length, nextCursor: null }, meta: { indexVersion: 1, scanning: false, elapsed: duration(1) } })
    const client = {
      getRecordSteps: (req: RecordStepsRequest) => {
        const ids: readonly string[] = req.sessionIds ?? []
        const rows = f.rows.filter((r) => r.kind === 'step' && ids.includes(r.step.sessionId))
        if (ids[0] === ROOT) return Promise.resolve(page(rows))
        lanes.push(...ids)
        if (f.held !== true) return Promise.resolve(page(rows))
        return new Promise<Reply<StepPage>>((resolve) => { send.push(() => { resolve(page(rows)) }) })
      },
      getStepDetail: (req: { readonly stepId: string }) => {
        const row = f.rows.find((r) => r.kind === 'step' && r.step.id === req.stepId)
        const step = row?.kind === 'step' ? (row.step as unknown as Step) : undefined
        return Promise.resolve({ ok: true, value: step, meta: { indexVersion: 1, scanning: false, elapsed: duration(1) } })
      },
      subscribe: () => noDraw,
    } as unknown as ReaderClient
    const controller = new RecordController()
    render(
      <>
        <River client={client} view={view} controller={controller} />
        <StepTable client={client} view={view} controller={controller} />
        <StepDetail client={client} view={view} controller={controller} />
      </>,
    )
    await settle()
    expect(controller.grouped).toBe(true)
    return { controller, lanes, send }
  }

  /** Past the wait for the drawn lanes to settle, their pages and the frames after. */
  async function lanesSettle(): Promise<void> {
    await settle()
    await act(async () => {
      await new Promise((done) => setTimeout(done, 200))
    })
    await settle()
    await settle()
  }

  const seek = (controller: RecordController, min: number): void => {
    const axis = controller.axis
    if (axis === null) throw new Error('The river has no axis')
    act(() => { controller.seekU(uOf(axis, T0 + min * MIN)) })
  }
  const space = (): void => {
    act(() => {
      screen.getByTestId('river-canvas').dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
    })
  }
  /** Runs animation frames 100 ms apart, 54 s of this run each, until the playhead passes `min`. */
  const playTo = (controller: RecordController, min: number): void => {
    act(() => {
      for (let i = 0; i < 400 && (controller.playhead?.time ?? 0) < T0 + min * MIN; i += 1) {
        const due = [...rafQueue.values()]
        rafQueue = new Map()
        clock += 100
        for (const callback of due) callback(clock)
      }
    })
    expect(controller.playhead?.time).toBeGreaterThanOrEqual(T0 + min * MIN)
  }
  const clickTableRow = async (id: string): Promise<void> => {
    const cell = document.querySelector(`[data-testid="step-table"] tr[data-row-id="${id}"] td`)
    if (cell === null) throw new Error(`The table has no row ${id}`)
    fireEvent.click(cell)
    await settle()
  }
  /** What each of the three views shows as selected. */
  const shown = () => ({
    river: stateOf().selected ?? stateOf().selectedWait,
    table: document.querySelector('[data-testid="step-table"] tr[aria-selected="true"]')?.getAttribute('data-row-id') ?? null,
    detail: screen.getByTestId('step-detail').dataset['step'],
  })
  const all = (id: string) => ({ river: id, table: id, detail: id })

  /** An agent from minute 58 to 66, one in the next hour from 60:00 to 60:04, and an unrelated one. */
  function overlapping(held = false): Fixture {
    seq = 0
    const rows = [stepRow(T0 + 10 * MIN), stepRow(T0 + 57 * MIN), stepRow(T0 + 58.5 * MIN, 'Edit', 'sub-a'), stepRow(T0 + 60 * MIN + SEC, 'Edit', 'sub-b'), stepRow(T0 + 150 * MIN + SEC, 'Edit', 'sub-c')]
    const a = agent('sub-a', 58, 66)
    const b = lasting('sub-b', 60, 4)
    const c = lasting('sub-c', 150, 2)
    return { rows, agents: [a, b, c], groups: [hour(0, a), hour(60, b), hour(120, c)], held }
  }

  it('scrubbing into a second hour that an open one overlaps loads its lane and selects its step', async () => {
    const f = overlapping()
    const { controller, lanes } = await open(f)
    seek(controller, 59)
    await lanesSettle()
    expect(lanes).toEqual(['sub-a'])
    expect(shown()).toEqual(all(idAt(f.rows, 2)))
    seek(controller, 60 + 2 / 60)
    const at = controller.playhead?.time
    await lanesSettle()
    expect(lanes).toEqual(['sub-a', 'sub-b'])
    expect(shown()).toEqual(all(idAt(f.rows, 3)))
    expect(controller.playhead?.time).toBe(at)
    expect(stateOf().lanesAbove).toBe(2)
    expect(stateOf().glyphs.map((g) => g.count)).toEqual([1])
  })

  it('selects the second lane’s step when the first lane’s page lands after the scrub has moved on', async () => {
    const f = overlapping(true)
    const { controller, lanes, send } = await open(f)
    seek(controller, 59)
    await lanesSettle()
    expect(send).toHaveLength(1)
    seek(controller, 60 + 2 / 60)
    act(() => { send[0]?.() })
    await lanesSettle()
    act(() => { for (const reply of send.slice(1)) reply() })
    await lanesSettle()
    expect(lanes).not.toContain('sub-c')
    expect(shown()).toEqual(all(idAt(f.rows, 3)))
  })

  it('playing into a second hour that an open one overlaps loads its lane and selects its step', async () => {
    const f = overlapping()
    const { controller, lanes } = await open(f)
    seek(controller, 57.5)
    space()
    playTo(controller, 61)
    space()
    await lanesSettle()
    expect([...new Set(lanes)].sort()).toEqual(['sub-a', 'sub-b'])
    expect(shown()).toEqual(all(idAt(f.rows, 3)))
    expect(stateOf().glyphs.map((g) => g.count)).toEqual([1])
  })

  /** A sub-agent at minute 40 to skip, a wait, two later main steps and an unrelated sub-agent. */
  function skippable(): Fixture {
    seq = 0
    const rows = [
      stepRow(T0 + MIN),
      stepRow(T0 + 40 * MIN + SEC, 'Edit', 'sub-a'),
      waitRow('w-1', T0 + 70 * MIN, T0 + 75 * MIN),
      stepRow(T0 + 80 * MIN),
      stepRow(T0 + 100 * MIN),
      stepRow(T0 + 150 * MIN + SEC, 'Edit', 'sub-c'),
    ]
    const a = lasting('sub-a', 40, 2)
    const c = lasting('sub-c', 150, 2)
    return { rows, agents: [a, c], groups: [hour(0, a), hour(120, c)] }
  }

  async function playedBriefly() {
    const f = skippable()
    const opened = await open(f)
    space()
    playTo(opened.controller, 5)
    space()
    await settle()
    expect(shown()).toEqual(all(idAt(f.rows, 0)))
    return { ...opened, f }
  }

  /** Resumes, plays to `min`, pauses, and lets any lane that was asked for land. */
  async function resumeTo(controller: RecordController, min: number): Promise<void> {
    space()
    playTo(controller, min)
    space()
    await lanesSettle()
  }

  it('resumes after a table jump from the picked row, asking for no skipped lane', async () => {
    const { controller, lanes, f } = await playedBriefly()
    await clickTableRow(idAt(f.rows, 3))
    await resumeTo(controller, 83)
    expect(shown()).toEqual(all(idAt(f.rows, 3)))
    expect(lanes).toEqual([])
    expect(stateOf().glyphs.map((g) => g.count)).toEqual([1, 1])
    await resumeTo(controller, 102)
    expect(shown()).toEqual(all(idAt(f.rows, 4)))
    expect(lanes).toEqual([])
  })

  it('resumes after a scrub jump from the scrubbed step, asking for no skipped lane', async () => {
    const { controller, lanes, f } = await playedBriefly()
    seek(controller, 85)
    await settle()
    expect(shown()).toEqual(all(idAt(f.rows, 3)))
    await resumeTo(controller, 88)
    expect(shown()).toEqual(all(idAt(f.rows, 3)))
    expect(controller.playhead?.time).toBeGreaterThanOrEqual(T0 + 88 * MIN)
    expect(lanes).toEqual([])
    expect(stateOf().glyphs.map((g) => g.count)).toEqual([1, 1])
  })

  it('keeps a picked wait selected on resume until the playhead reaches a later step', async () => {
    const { controller, lanes, f } = await playedBriefly()
    await clickTableRow(idAt(f.rows, 2))
    await resumeTo(controller, 73)
    expect(controller.selection?.id).toBe('w-1')
    expect(stateOf().selectedWait).toBe('w-1')
    expect(lanes).toEqual([])
    await resumeTo(controller, 82)
    expect(shown()).toEqual(all(idAt(f.rows, 3)))
  })
})
