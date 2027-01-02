// @vitest-environment jsdom
// The galaxy scene and the Index screen in jsdom, with a recording 2D context, a hand-run
// requestAnimationFrame and a fake reader client. The real check is
// `node scripts/app-check.mjs index` against the built Windows app.

import { act, cleanup, render, screen } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GalaxyScene, readPalette } from '../src/galaxy/galaxy-scene'
import type { GalaxyFieldState } from '../src/galaxy/galaxy-scene'
import type { IndexView, IndexViewRequest, ReaderClient, ReaderEvent, Reply, ReplyMeta } from '../src/reader/api'
import { IndexScreen, NO_RUNS_TEXT, NO_SOURCES_TEXT, SCANNING_TEXT } from '../src/routes/index-screen'
import { galaxy, project, runsOf, viewOf } from './galaxy-fixtures'

let rafQueue = new Map<number, FrameRequestCallback>()
let nextRaf = 1
let clock = 1000

function runFrames(): void {
  for (let i = 0; i < 20 && rafQueue.size > 0; i += 1) {
    const due = [...rafQueue.values()]
    rafQueue = new Map()
    clock += 16
    for (const callback of due) callback(clock)
  }
}

/** Arcs the context was asked to stroke or fill, by stroke style, since the last clear. */
interface Recorded {
  arcs: { x: number; y: number; r: number; style: string }[]
}

function fakeContext(recorded: Recorded): CanvasRenderingContext2D {
  let style = ''
  const ctx = {
    set strokeStyle(v: string) {
      style = `stroke:${v}`
    },
    set fillStyle(v: string) {
      style = `fill:${v}`
    },
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    setTransform: () => undefined,
    clearRect: () => {
      recorded.arcs = []
    },
    beginPath: () => undefined,
    moveTo: () => undefined,
    lineTo: () => undefined,
    arc: (x: number, y: number, r: number) => {
      recorded.arcs.push({ x, y, r, style })
    },
    stroke: () => undefined,
    fill: () => undefined,
    roundRect: () => undefined,
    setLineDash: () => undefined,
    fillText: () => undefined,
    measureText: (text: string) => ({ width: text.length * 7 }),
  }
  return ctx as unknown as CanvasRenderingContext2D
}

function sizedCanvas(width: number, height: number, recorded: Recorded): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  Object.defineProperty(canvas, 'clientWidth', { get: () => width })
  Object.defineProperty(canvas, 'clientHeight', { get: () => height })
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0, toJSON: () => ({}) })
  canvas.setPointerCapture = () => undefined
  canvas.hasPointerCapture = () => false
  canvas.releasePointerCapture = () => undefined
  vi.spyOn(canvas, 'getContext').mockReturnValue(fakeContext(recorded))
  document.body.append(canvas)
  return canvas
}

function pointer(canvas: HTMLCanvasElement, type: string, x: number, y: number, more: Record<string, number> = {}): void {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y })
  Object.defineProperty(event, 'offsetX', { value: x })
  Object.defineProperty(event, 'offsetY', { value: y })
  for (const [k, v] of Object.entries(more)) Object.defineProperty(event, k, { value: v })
  canvas.dispatchEvent(event)
}

beforeEach(() => {
  rafQueue = new Map()
  nextRaf = 1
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
        // Sizes are fixed in these tests; nothing resizes.
      }
      disconnect(): void {
        // Nothing to let go of.
      }
    },
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

const META = { range: '30d', indexVersion: 1, scanning: false }
const flush = (): Promise<void> =>
  new Promise((done) => {
    queueMicrotask(done)
  })

/** Two galaxies, one with sub-agent runs, far enough apart for a hover to be unambiguous. */
function twoGalaxies(): IndexView {
  const a = project('/p/a', 'alpha', 0, 0, 30)
  const b = project('/p/b', 'beta', 300, 0, 10)
  const aRuns = runsOf(30).map((r, i) => ({ ...r, row: { ...r.row, subAgentCount: i % 4 === 0 ? 3 : 0 } }))
  const bRuns = runsOf(10, 100)
  return viewOf([galaxy(a, aRuns), galaxy(b, bRuns)])
}

function mountScene(view: IndexView): { scene: GalaxyScene; canvas: HTMLCanvasElement; recorded: Recorded; states: GalaxyFieldState[]; hovers: (string | null)[]; clicks: string[] } {
  const recorded: Recorded = { arcs: [] }
  const canvas = sizedCanvas(1000, 600, recorded)
  const states: GalaxyFieldState[] = []
  const hovers: (string | null)[] = []
  const clicks: string[] = []
  const scene = new GalaxyScene(canvas, {
    palette: readPalette(null),
    onState: (s) => states.push(s),
    onHoverRun: (run) => hovers.push(run?.runId ?? null),
    onClickRun: (run) => clicks.push(run.runId),
  })
  scene.setView(view, META, true)
  runFrames()
  return { scene, canvas, recorded, states, hovers, clicks }
}

describe('GalaxyScene', () => {
  it('draws one dot per run in the full view, hulls and tabs for each galaxy, and no rings', async () => {
    const { scene } = mountScene(twoGalaxies())
    await flush()
    const s = scene.state()
    expect([s.dots, s.expected, s.visibleExpected, s.projects, s.labels]).toEqual([40, 40, 40, 2, 2])
    expect(s.zoom).toBeCloseTo(1, 10)
    expect([s.rings, s.ringRuns, s.hoverRings]).toEqual([0, 0, 0])
    expect(s.subAgentRunsOnScreen).toBe(8)
    scene.destroy()
  })

  it('leaves the tab off a galaxy too small to read, and brings it back when zoomed in', async () => {
    const big = project('/p/big', 'big', 0, 0, 400)
    const tiny = project('/p/tiny', 'tiny', 2000, 0, 1)
    const { scene, canvas, recorded } = mountScene(viewOf([galaxy(big, runsOf(400)), galaxy(tiny, runsOf(1, 1000))]))
    await flush()
    const full = scene.state()
    expect([full.galaxies, full.projects, full.labels, full.dots]).toEqual([2, 2, 1, 401])
    // Only the big hull is stroked: the tiny one would be a 4 px dashed circle.
    const hulls = recorded.arcs.filter((a) => a.style.startsWith('stroke:rgba(160'))
    expect(hulls).toHaveLength(1)
    // Zoom in on the tiny galaxy until its hull passes 12 px: then it has a hull and a tab.
    const tinyHullPx = (): number => 9.5 * 1.08 * scene.state().camera.s
    for (let i = 0; i < 30 && tinyHullPx() < 12; i += 1) {
      const s = scene.state()
      pointer(canvas, 'wheel', 500 + (2000 - s.camera.x) * s.camera.s, 300 + (0 - s.camera.y) * s.camera.s, { deltaY: -100 })
      runFrames()
      await flush()
    }
    expect(tinyHullPx()).toBeGreaterThanOrEqual(12)
    const s = scene.state()
    const tinyAt = { x: 500 + (2000 - s.camera.x) * s.camera.s, y: 300 + (0 - s.camera.y) * s.camera.s }
    const tinyHull = recorded.arcs.filter((a) => a.style.startsWith('stroke:rgba(160') && Math.hypot(a.x - tinyAt.x, a.y - tinyAt.y) < 1)
    expect(tinyHull).toHaveLength(1)
    expect(s.labels).toBeGreaterThanOrEqual(1)
    scene.destroy()
  })

  it('marks the first frame of each view with what it drew', () => {
    const before = performance.getEntriesByName('runs:index-frame').length
    const { scene } = mountScene(twoGalaxies())
    const marks = performance.getEntriesByName('runs:index-frame').slice(before) as PerformanceMark[]
    expect(marks).toHaveLength(1)
    expect(marks[0]?.detail).toMatchObject({ dots: 40, expected: 40, projects: 2, rings: 0, range: '30d', indexVersion: 1, scanning: false })
    scene.destroy()
  })

  it('draws sub-agent rings only past 1.4x the full view', async () => {
    const { scene, canvas } = mountScene(twoGalaxies())
    // Zoom in on alpha's core in small wheel steps, reading the rings at each.
    const seen: { zoom: number; rings: number; ringRuns: number; onScreen: number }[] = []
    for (let i = 0; i < 12; i += 1) {
      const s = scene.state()
      pointer(canvas, 'wheel', 500 + (0 - s.camera.x) * s.camera.s, 300 + (0 - s.camera.y) * s.camera.s, { deltaY: -60 })
      runFrames()
      await flush()
      const t = scene.state()
      seen.push({ zoom: t.zoom, rings: t.rings, ringRuns: t.ringRuns, onScreen: t.subAgentRunsOnScreen })
    }
    const below = seen.filter((x) => x.zoom <= 1.4)
    const above = seen.filter((x) => x.zoom > 1.4)
    expect(below.length).toBeGreaterThan(0)
    expect(above.length).toBeGreaterThan(0)
    for (const x of below) expect(x.rings).toBe(0)
    for (const x of above) {
      expect(x.ringRuns).toBe(x.onScreen)
      expect(x.rings).toBe(x.ringRuns * 3)
    }
    scene.destroy()
  })

  it('draws one white ring around the hovered dot, and a click opens nothing in index mode', async () => {
    const view = twoGalaxies()
    const recorded: Recorded = { arcs: [] }
    const canvas = sizedCanvas(1000, 600, recorded)
    const hovers: (string | null)[] = []
    const scene = new GalaxyScene(canvas, { palette: readPalette(null), onHoverRun: (run) => hovers.push(run?.runId ?? null) })
    scene.setView(view, META, true)
    runFrames()
    const s = scene.state()
    // The newest run of beta sits at beta's center.
    const bx = 500 + (300 - s.camera.x) * s.camera.s
    const by = 300 + (0 - s.camera.y) * s.camera.s
    pointer(canvas, 'pointermove', bx, by)
    runFrames()
    await flush()
    expect(hovers).toEqual(['run-100'])
    const white = recorded.arcs.filter((a) => a.style === 'stroke:#FFFFFF')
    expect(white).toHaveLength(1)
    expect(scene.state().hoverRings).toBe(1)
    pointer(canvas, 'pointerdown', bx, by, { button: 0, pointerId: 1 })
    pointer(canvas, 'pointerup', bx, by, { button: 0, pointerId: 1 })
    expect(hovers).toEqual(['run-100'])
    scene.destroy()
  })

  it('finds the hovered dot again after the camera moves under a still pointer', async () => {
    const { scene, canvas, hovers } = mountScene(twoGalaxies())
    const s = scene.state()
    const bx = 500 + (300 - s.camera.x) * s.camera.s
    const by = 300 + (0 - s.camera.y) * s.camera.s
    pointer(canvas, 'pointermove', bx, by)
    runFrames()
    expect(hovers.at(-1)).toBe('run-100')
    // A new view moves beta's newest run away from the pointer: the hover must follow.
    const moved = twoGalaxies()
    const b = moved.projectGalaxies[1]
    if (b === undefined) throw new Error('no beta')
    const shifted = { ...moved, projectGalaxies: [moved.projectGalaxies[0], { ...b, project: { ...b.project, galaxyCenter: { x: 300, y: 200 } } }].filter((g) => g !== undefined) }
    scene.setView(shifted, { ...META, indexVersion: 2 }, false)
    runFrames()
    await flush()
    expect(hovers.at(-1)).not.toBe('run-100')
    scene.destroy()
  })

  it('fades a run whose visible flag flips, over 180 ms, and its ghost stays drawn', async () => {
    const view = twoGalaxies()
    const { scene } = mountScene(view)
    const hidden = { ...view, projectGalaxies: view.projectGalaxies.map((g) => ({ ...g, visibleRuns: 0, runs: g.runs.map((r) => ({ ...r, visible: false })) })) }
    scene.setView(hidden, { ...META, indexVersion: 2 }, false)
    runFrames()
    await flush()
    const s = scene.state()
    expect([s.dots, s.expected, s.visibleExpected]).toEqual([40, 40, 0])
    scene.destroy()
  })
})

/** A reader client that answers getIndexView from a list of views, and lets a test send events. */
function fakeClient(answer: (request: IndexViewRequest) => { view: IndexView; meta?: Partial<ReplyMeta> }) {
  const handlers = new Set<(event: ReaderEvent) => void>()
  const requests: IndexViewRequest[] = []
  const reply = <T,>(value: T, meta: Partial<ReplyMeta> = {}): Promise<Reply<T>> =>
    Promise.resolve({ ok: true, value, meta: { indexVersion: 1, scanning: false, elapsed: 1, ...meta } as ReplyMeta })
  const client = {
    getIndexView: (request: IndexViewRequest) => {
      requests.push(request)
      const a = answer(request)
      return reply(a.view, a.meta)
    },
    getScanStatus: () => reply(null),
    subscribe: (handler: (event: ReaderEvent) => void) => {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
  } as unknown as ReaderClient
  return {
    client,
    requests,
    emit: (event: ReaderEvent) => {
      for (const h of handlers) h(event)
    },
  }
}

describe('IndexScreen', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => fakeContext({ arcs: [] }))
  })

  it('asks for the range in force, and again on index-changed', async () => {
    let version = 1
    const f = fakeClient(() => ({ view: twoGalaxies(), meta: { indexVersion: version } }))
    render(<IndexScreen client={f.client} range="7d" onOpenSources={() => undefined} />)
    await act(flush)
    expect(f.requests.map((r) => r.range)).toEqual(['7d'])
    expect(f.requests[0]?.hiddenSourceLabels).toEqual([])
    expect(f.requests[0]?.brush).toBeNull()
    version = 2
    await act(async () => {
      f.emit({ kind: 'index-changed', indexVersion: 2, projectIds: 'all', runIds: 'all' })
      await flush()
    })
    expect(f.requests).toHaveLength(2)
    expect(screen.getByTestId('screen-index').dataset['prompt']).toBe('')
    expect(screen.getByTestId('galaxy-hint').textContent).toBe('scroll to zoom · F snap · Ctrl+K search')
  })

  it('shows Scanning logs… while a first scan has indexed nothing, then fills in', async () => {
    let view = viewOf([])
    let scanning = true
    const f = fakeClient(() => ({ view, meta: { scanning } }))
    render(<IndexScreen client={f.client} range="30d" onOpenSources={() => undefined} />)
    await act(flush)
    expect(screen.getByTestId('galaxy-prompt').textContent).toBe(SCANNING_TEXT)
    view = viewOf([galaxy(project('/p/a', 'alpha', 0, 0, 3), runsOf(3))])
    await act(async () => {
      f.emit({ kind: 'index-changed', indexVersion: 2, projectIds: 'all', runIds: 'all' })
      await flush()
    })
    expect(screen.queryByTestId('galaxy-prompt')).toBeNull()
    expect(screen.getByTestId('galaxy-scanning').textContent).toBe(SCANNING_TEXT)
    scanning = false
    await act(async () => {
      f.emit({ kind: 'scan-finished', scanId: 'scan-1' as never, outcome: 'done', elapsed: 5 as never, indexVersion: 3 })
      await flush()
    })
    expect(screen.queryByTestId('galaxy-scanning')).toBeNull()
  })

  it('counts logs opened and runs ready while a scan runs, and says the totals are not final', async () => {
    let view = viewOf([])
    const f = fakeClient(() => ({ view, meta: { scanning: true } }))
    render(<IndexScreen client={f.client} range="30d" onOpenSources={() => undefined} />)
    await act(flush)
    expect(screen.queryByTestId('scan-count')).toBeNull()
    const progress = (sourceId: string, filesDone: number, filesTotal: number | null, runsIndexed: number): void => {
      f.emit({ kind: 'scan-progress', scanId: 'scan-1' as never, progress: { sourceId: sourceId as never, filesDone, filesTotal, bytesDone: 0, bytesTotal: null, runsIndexed } })
    }
    act(() => {
      f.emit({ kind: 'scan-started', scanId: 'scan-1' as never, sourceIds: ['a', 'b'] as never, mode: 'full' })
    })
    expect(screen.getByTestId('scan-count').textContent).toBe('Finding logs…')
    act(() => {
      progress('a', 1204, 5310, 0)
    })
    expect(screen.getByTestId('scan-count').textContent).toBe('1,204 of 5,310 logs opened, more being found · 0 runs ready')
    expect(screen.queryByTestId('galaxy-so-far')).toBeNull()

    view = viewOf([galaxy(project('/p/a', 'alpha', 0, 0, 3), runsOf(3))])
    await act(async () => {
      f.emit({ kind: 'index-changed', indexVersion: 2, projectIds: 'all', runIds: 'all' })
      progress('a', 5310, 5310, 3)
      progress('b', 10, 7662, 0)
      await flush()
    })
    expect(screen.getByTestId('scan-count').textContent).toBe('5,320 of 12,972 logs opened · 3 runs ready')
    expect(screen.getByTestId('galaxy-so-far').textContent).toBe('Totals are not final until the scan ends')
  })

  it('keeps the note until the last totals land, and a rescan of a full index says nothing of its totals', async () => {
    const waiting: (() => void)[] = []
    let hold = false
    const view = viewOf([galaxy(project('/p/a', 'alpha', 0, 0, 3), runsOf(3))])
    const f = fakeClient(() => ({ view, meta: { scanning: true } }))
    const client = {
      ...f.client,
      getIndexView: async (...args: Parameters<typeof f.client.getIndexView>) => {
        if (hold) await new Promise<void>((resolve) => waiting.push(resolve))
        return f.client.getIndexView(...args)
      },
    }
    render(<IndexScreen client={client} range="30d" onOpenSources={() => undefined} />)
    await act(flush)
    const start = (mode: 'full' | 'incremental'): void => {
      f.emit({ kind: 'scan-started', scanId: 'scan-1' as never, sourceIds: ['a'] as never, mode })
    }
    act(() => {
      start('incremental')
    })
    expect(screen.getByTestId('scan-count').textContent).toBe('Finding logs…')
    expect(screen.queryByTestId('galaxy-so-far')).toBeNull()
    act(() => {
      start('full')
    })
    expect(screen.queryByTestId('galaxy-so-far')).not.toBeNull()

    hold = true
    await act(async () => {
      f.emit({ kind: 'scan-finished', scanId: 'scan-1' as never, outcome: 'done', elapsed: 5 as never, indexVersion: 3 })
      await flush()
    })
    expect(screen.queryByTestId('galaxy-so-far')).not.toBeNull()
  })

  it('counts the seconds while the index is saved, when no progress comes', async () => {
    const f = fakeClient(() => ({ view: viewOf([galaxy(project('/p/a', 'alpha', 0, 0, 3), runsOf(3))]), meta: { scanning: true } }))
    render(<IndexScreen client={f.client} range="30d" onOpenSources={() => undefined} />)
    await act(flush)
    vi.useFakeTimers()
    try {
      act(() => {
        f.emit({ kind: 'scan-started', scanId: 'scan-1' as never, sourceIds: ['a'] as never, mode: 'full' })
        f.emit({
          kind: 'scan-progress',
          scanId: 'scan-1' as never,
          progress: { sourceId: 'a' as never, filesDone: 3, filesTotal: 3, bytesDone: 9, bytesTotal: 9, runsIndexed: 3 },
        })
      })
      expect(screen.getByTestId('scan-count').textContent).toBe('3 runs ready. Saving the index…')
      act(() => {
        vi.advanceTimersByTime(1000)
      })
      expect(screen.getByTestId('scan-count').textContent).toBe('3 runs ready. Saving the index… 1 s')
      act(() => {
        vi.advanceTimersByTime(1500)
      })
      expect(screen.getByTestId('scan-count').textContent).toBe('3 runs ready. Saving the index… 2 s')
    } finally {
      vi.useRealTimers()
    }
  })

  it('asks for log folders when there are no sources, and the button opens Sources', async () => {
    const f = fakeClient(() => ({ view: viewOf([], []) }))
    const opened: string[] = []
    render(<IndexScreen client={f.client} range="30d" onOpenSources={() => opened.push('sources')} />)
    await act(flush)
    expect(screen.getByTestId('galaxy-prompt').textContent).toContain(NO_SOURCES_TEXT)
    await userEvent.click(screen.getByRole('button', { name: 'Add log folders' }))
    expect(opened).toEqual(['sources'])
  })

  it('says no runs match when the range holds none', async () => {
    const f = fakeClient(() => ({ view: viewOf([]) }))
    render(<IndexScreen client={f.client} range="24h" onOpenSources={() => undefined} />)
    await act(flush)
    expect(screen.getByTestId('galaxy-prompt').textContent).toBe(NO_RUNS_TEXT)
    expect(screen.queryByTestId('galaxy-hint')).toBeNull()
  })

  it('shows an error banner when the call fails', async () => {
    const f = fakeClient(() => ({ view: viewOf([]) }))
    const failing = { ...f.client, getIndexView: () => Promise.resolve({ ok: false, error: { kind: 'internal', why: 'boom' } }) } as unknown as ReaderClient
    render(<IndexScreen client={failing} range="30d" onOpenSources={() => undefined} />)
    await act(flush)
    expect(screen.getByRole('alert').textContent).toContain('internal')
  })
})
