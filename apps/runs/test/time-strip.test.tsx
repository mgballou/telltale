// @vitest-environment jsdom
// The day strip's arithmetic, its canvas scene with a recording 2D context and a hand-run
// requestAnimationFrame, and the brush through the Index screen with a fake reader client. The
// real check is `node scripts/app-check.mjs strip` against the built Windows app.

import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

import { instant } from 'agent-logs'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DailyStripCount, IndexView, IndexViewRequest, ReaderClient, Reply } from '../src/reader/api'
import { localDays, windowOf } from '../src/reader/index-view'
import { IndexScreen } from '../src/routes/index-screen'
import {
  brushForRequest,
  captionOf,
  columnDots,
  familyOrder,
  geometryOf,
  columnX,
  edgeX,
  nudge,
  pickOfSpan,
  runsPerDot,
  spanOfBrush,
  tickIndices,
} from '../src/strip/strip-layout'
import { OUTSIDE_ALPHA, StripScene, readStripPalette } from '../src/strip/strip-scene'
import type { TimeStripState } from '../src/strip/strip-scene'
import { TimeStrip } from '../src/strip/time-strip'
import { galaxy, project, runsOf, viewOf } from './galaxy-fixtures'

const DAY = 86_400_000
const UTC = 'UTC'
/** 30 UTC days, Oct 23 to Nov 21, 2026, as `getIndexView` gives them for `asOf` on Nov 21. */
const OCT_23 = Date.parse('2026-10-23T00:00:00Z')

function day(i: number, families: Record<string, number>, hidden = 0): DailyStripCount {
  const visible = Object.values(families).reduce((a, b) => a + b, 0)
  return {
    date: instant(OCT_23 + i * DAY),
    totalRuns: visible + hidden,
    visibleRuns: visible,
    runsByFamily: Object.entries(families)
      .map(([family, count]) => ({ family, count }))
      .filter((f) => f.count > 0)
      .sort((a, b) => b.count - a.count),
  }
}

function strip30(): DailyStripCount[] {
  return Array.from({ length: 30 }, (_, i) => day(i, i % 7 === 3 ? {} : { 'claude-opus': (i * 7) % 11, 'gpt-6-luna': i % 4 }, i === 12 ? 3 : 0))
}

function viewWith(days: readonly DailyStripCount[], brush: IndexView['brushRange'] = null, range: IndexView['range'] = '30d'): IndexView {
  const base = viewOf([galaxy(project('/p/a', 'alpha', 0, 0, 10), runsOf(10))])
  const start = days[0]?.date ?? instant(OCT_23)
  return { ...base, range, window: { start, end: instant(Number(days.at(-1)?.date ?? start) + DAY) }, brushRange: brush, dailyStrip: days }
}

describe('strip layout', () => {
  it('fits the busiest day in 12 dots, linearly', () => {
    expect([runsPerDot(0), runsPerDot(5), runsPerDot(12), runsPerDot(13), runsPerDot(120), runsPerDot(121)]).toEqual([1, 1, 1, 2, 10, 11])
  })

  it('stacks families in one order across the strip, hidden runs gray on top', () => {
    const days = [day(0, { 'claude-sonnet': 2, 'claude-opus': 1 }), day(1, { 'claude-opus': 5 }, 2)]
    const order = familyOrder(days)
    expect(order).toEqual(['claude-opus', 'claude-sonnet'])
    expect(columnDots(days[0] ?? day(0, {}), 1, order)).toEqual(['claude-opus', 'claude-sonnet', 'claude-sonnet'])
    expect(columnDots(days[1] ?? day(0, {}), 1, order)).toEqual(['claude-opus', 'claude-opus', 'claude-opus', 'claude-opus', 'claude-opus', null, null])
    // Two runs a dot: ceil(7 / 2) = 4 dots, each the color of its first run.
    expect(columnDots(days[1] ?? day(0, {}), 2, order)).toEqual(['claude-opus', 'claude-opus', 'claude-opus', null])
    expect(columnDots(day(2, {}), 2, order)).toEqual([])
  })

  it('puts five date ticks on 30 days, a week apart', () => {
    expect(tickIndices(30)).toEqual([0, 7, 14, 21, 29])
    expect(tickIndices(42)).toEqual([0, 10, 20, 30, 41])
    expect(tickIndices(368)).toEqual([0, 92, 184, 276, 367])
    expect(tickIndices(7)).toEqual([0, 2, 4, 6])
    expect(tickIndices(2)).toEqual([0, 1])
    expect(tickIndices(1)).toEqual([0])
    expect(tickIndices(0)).toEqual([])
  })

  it('captions the range with its dates', () => {
    const days = strip30()
    expect(captionOf(days, UTC)).toBe('Oct 23 to Nov 21, 2026')
    expect(captionOf(days.slice(0, 1), UTC)).toBe('Oct 23, 2026')
    const years = [day(0, {}), { ...day(0, {}), date: instant(Date.parse('2027-01-02T00:00:00Z')) }]
    expect(captionOf(years, UTC)).toBe('Oct 23, 2026 to Jan 2, 2027')
    expect(captionOf([], UTC)).toBe('')
    // Local days: Oct 23 00:00 in Tokyo is Oct 22 15:00 UTC.
    const tokyo = [{ ...day(0, {}), date: instant(Date.parse('2026-10-22T15:00:00Z')) }]
    expect(captionOf(tokyo, 'Asia/Tokyo')).toBe('Oct 23, 2026')
  })

  it('maps a brush between columns, picked days and a request inside the window', () => {
    const days = strip30()
    const brush = { start: instant(OCT_23 + 4 * DAY), end: instant(OCT_23 + 7 * DAY) }
    const span = spanOfBrush(days, brush)
    expect(span).toEqual({ first: 4, last: 6 })
    const pick = pickOfSpan(days, span)
    expect(pick).toEqual({ firstDay: OCT_23 + 4 * DAY, lastDay: OCT_23 + 6 * DAY })
    const asOf = Date.parse('2026-11-21T12:00:00Z')
    expect(brushForRequest(pick, '30d', asOf, UTC)).toEqual(brush)
    // Every day picked is no brush at all.
    expect(pickOfSpan(days, { first: 0, last: 29 })).toBeNull()
    expect(spanOfBrush(days, null)).toBeNull()
  })

  it('cuts a whole-day brush to the 24h window, and drops one the window has left', () => {
    const asOf = Date.parse('2026-11-21T12:00:00Z')
    const yesterday = { firstDay: Date.parse('2026-11-20T00:00:00Z'), lastDay: Date.parse('2026-11-20T00:00:00Z') }
    expect(brushForRequest(yesterday, '24h', asOf, UTC)).toEqual({ start: instant(asOf - DAY), end: instant(Date.parse('2026-11-21T00:00:00Z')) })
    const today = { firstDay: Date.parse('2026-11-21T00:00:00Z'), lastDay: Date.parse('2026-11-21T00:00:00Z') }
    expect(brushForRequest(today, '24h', asOf, UTC)).toEqual({ start: instant(Date.parse('2026-11-21T00:00:00Z')), end: instant(asOf + 1) })
    // A day picked in 7d that a later asOf has pushed out of the window.
    const old = { firstDay: Date.parse('2026-11-15T00:00:00Z'), lastDay: Date.parse('2026-11-15T00:00:00Z') }
    expect(brushForRequest(old, '7d', asOf + DAY, UTC)).toBeNull()
    // A brush over a 25-hour local day ends at the next local midnight.
    const ny = { firstDay: Date.parse('2026-11-01T04:00:00Z'), lastDay: Date.parse('2026-11-01T04:00:00Z') }
    expect(brushForRequest(ny, 'all', asOf, 'America/New_York')).toEqual({ start: instant(ny.firstDay), end: instant(Date.parse('2026-11-02T05:00:00Z')) })
  })

  it('nudges a handle one day, never past the other or the ends', () => {
    expect(nudge({ first: 3, last: 5 }, 'start', -1, 30)).toEqual({ first: 2, last: 5 })
    expect(nudge({ first: 5, last: 5 }, 'start', 1, 30)).toEqual({ first: 5, last: 5 })
    expect(nudge({ first: 0, last: 29 }, 'end', 1, 30)).toEqual({ first: 0, last: 29 })
    expect(nudge({ first: 0, last: 29 }, 'end', -1, 30)).toEqual({ first: 0, last: 28 })
  })

  it('keeps strip modules free of reader internals', () => {
    const stripDir = resolve(import.meta.dirname, '../src/strip')
    for (const file of readdirSync(stripDir).filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'))) {
      const code = readFileSync(resolve(stripDir, file), 'utf8')
      const imports = [...code.matchAll(/import\s+(type\s+)?[\s\S]*?\sfrom\s+['"]([^'"]+)['"]/g)]
      for (const [, isType, target] of imports) {
        if (target?.includes('reader/') === true) {
          expect(target, `${file} should only import types from reader/api`).toBe('../reader/api')
          expect(isType, `${file} reader/api import should be type-only`).toBe('type ')
        }
      }
    }
  })
})

/* ------------------------------------------------------------ the scene -- */

let rafQueue = new Map<number, FrameRequestCallback>()
let nextRaf = 1

function runFrames(): void {
  for (let i = 0; i < 20 && rafQueue.size > 0; i += 1) {
    const due = [...rafQueue.values()]
    rafQueue = new Map()
    for (const callback of due) callback(performance.now())
  }
}

interface Dot {
  readonly x: number
  readonly y: number
  readonly style: string
  readonly alpha: number
}

/** A 2D context that records the dots it fills, with the fill style and alpha in force. */
function fakeContext(dots: Dot[], texts: string[]): CanvasRenderingContext2D {
  let style = ''
  const ctx = {
    set strokeStyle(_v: string) {
      // Strokes are the frame and ticks; the tests read dots and text.
    },
    set fillStyle(v: string) {
      style = v
    },
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    setTransform: () => undefined,
    clearRect: () => {
      dots.length = 0
      texts.length = 0
    },
    beginPath: () => undefined,
    moveTo: () => undefined,
    lineTo: () => undefined,
    arc: (x: number, y: number) => {
      dots.push({ x, y, style, alpha: ctx.globalAlpha })
    },
    stroke: () => undefined,
    fill: () => undefined,
    roundRect: () => undefined,
    setLineDash: () => undefined,
    fillText: (text: string) => {
      texts.push(text)
    },
    measureText: (text: string) => ({ width: text.length * 6.6 }),
  }
  return ctx as unknown as CanvasRenderingContext2D
}

function sized(el: HTMLElement, width: number, height: number): void {
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => width })
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => height })
  el.getBoundingClientRect = () => ({ left: 0, top: 0, right: width, bottom: height, width, height, x: 0, y: 0, toJSON: () => ({}) })
}

function pointer(target: HTMLElement, type: string, x: number, y = 30): void {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 })
  Object.defineProperty(event, 'pointerId', { value: 1 })
  target.dispatchEvent(event)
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

const flush = (): Promise<void> =>
  new Promise((done) => {
    queueMicrotask(done)
  })

function mountScene(view: IndexView) {
  const dots: Dot[] = []
  const texts: string[] = []
  const box = document.createElement('div')
  const canvas = document.createElement('canvas')
  const start = document.createElement('div')
  const end = document.createElement('div')
  box.append(canvas, start, end)
  document.body.append(box)
  sized(box, 1000, 71)
  sized(canvas, 1000, 71)
  box.setPointerCapture = () => undefined
  box.hasPointerCapture = () => false
  box.releasePointerCapture = () => undefined
  vi.spyOn(canvas, 'getContext').mockReturnValue(fakeContext(dots, texts))
  const commits: unknown[] = []
  const states: TimeStripState[] = []
  const scene = new StripScene(box, canvas, {
    palette: readStripPalette(null),
    timeZone: UTC,
    handles: { start, end },
    onCommit: (span) => commits.push(span),
    onState: (s) => states.push(s),
  })
  scene.setView(view, { range: '30d', indexVersion: 1, asOf: Date.parse('2026-11-21T12:00:00Z') })
  runFrames()
  return { scene, box, start, end, dots, texts, commits, states }
}

describe('StripScene', () => {
  it('draws ceil(count / per) dots a day in model colors, hidden runs gray, five ticks and the frame', async () => {
    const days = strip30()
    const { scene, dots, texts, start, end } = mountScene(viewWith(days))
    await flush()
    const s = scene.state()
    const max = Math.max(...days.map((d) => d.totalRuns))
    expect(s.per).toBe(runsPerDot(max))
    expect(s.columns.map((c) => c.total)).toEqual(days.map((d) => d.totalRuns))
    expect(s.columns.map((c) => c.dots)).toEqual(days.map((d) => Math.ceil(d.totalRuns / s.per)))
    expect(dots).toHaveLength(s.columns.reduce((n, c) => n + c.dots, 0))
    const palette = readStripPalette(null)
    // Day 12 holds 7 opus runs and three hidden ones: opus at the bottom, gray on top.
    const g = geometryOf(1000, 71, 30)
    const col12 = dots.filter((d) => Math.abs(d.x - columnX(g, 12)) < 0.01).sort((a, b) => a.y - b.y)
    expect(col12).toHaveLength(Math.ceil(10 / s.per))
    expect(col12[0]?.style).toBe(palette.dimDot)
    expect(col12.at(-1)?.style).toBe(palette.swatches.opus)
    expect(texts).toEqual(['Oct 23', 'Oct 30', 'Nov 6', 'Nov 13', 'Nov 21'])
    expect([s.ticks, s.dimmed, s.brush]).toEqual([5, 0, null])
    // The handles sit on the frame's two ends.
    expect(start.style.left).toBe(`${String(Math.round(edgeX(g, 0) - 3))}px`)
    expect(end.style.left).toBe(`${String(Math.round(edgeX(g, 30) - 3))}px`)
    scene.destroy()
  })

  it('a drag redraws only the strip, dims the days outside, and commits once on release', async () => {
    const { scene, box, start, end, dots, commits } = mountScene(viewWith(strip30()))
    const g = geometryOf(1000, 71, 30)
    pointer(start, 'pointerdown', edgeX(g, 0))
    pointer(box, 'pointermove', edgeX(g, 10) + 2)
    runFrames()
    await flush()
    expect(commits).toEqual([])
    let s = scene.state()
    expect([s.dragging, s.brush, s.dimmed]).toEqual([true, { first: 10, last: 29 }, 10])
    expect(dots.some((d) => d.alpha > 0 && d.alpha < 0.5)).toBe(true)
    pointer(box, 'pointerup', edgeX(g, 10) + 2)
    pointer(end, 'pointerdown', edgeX(g, 30))
    pointer(box, 'pointermove', edgeX(g, 13) - 1)
    pointer(box, 'pointerup', edgeX(g, 13) - 1)
    runFrames()
    await flush()
    expect(commits).toEqual([
      { first: 10, last: 29 },
      { first: 10, last: 12 },
    ])
    // Until the reply lands, the strip keeps the brush the person left.
    s = scene.state()
    expect([s.dragging, s.brush, s.dimmed]).toEqual([false, { first: 10, last: 12 }, 27])
    expect(OUTSIDE_ALPHA).toBeLessThan(0.5)
    scene.destroy()
  })

  it('a click without a drag changes nothing; a drag across empty days draws a new brush', () => {
    const { scene, box, commits } = mountScene(viewWith(strip30()))
    const g = geometryOf(1000, 71, 30)
    pointer(box, 'pointerdown', columnX(g, 5))
    pointer(box, 'pointerup', columnX(g, 5))
    expect(commits).toEqual([])
    // With no brush every day is inside it, so a drag moves nothing and draws a new one.
    pointer(box, 'pointerdown', columnX(g, 5))
    pointer(box, 'pointermove', columnX(g, 3))
    pointer(box, 'pointerup', columnX(g, 3))
    expect(commits).toEqual([{ first: 3, last: 5 }])
    scene.destroy()
  })

  it('gives back the reply\'s brush when the reader fails the one it was sent', () => {
    const { scene, commits } = mountScene(viewWith(strip30()))
    scene.commit({ first: 2, last: 4 })
    expect(commits).toEqual([{ first: 2, last: 4 }])
    expect(scene.span()).toEqual({ first: 2, last: 4 })
    scene.cancelPending()
    expect(scene.span()).toBeNull()
    scene.destroy()
  })

  it('takes the brush from the reply, and draws an empty range as a baseline and 0 runs', async () => {
    const days = strip30()
    const { scene, texts } = mountScene(viewWith(days, { start: instant(OCT_23 + 2 * DAY), end: instant(OCT_23 + 5 * DAY) }))
    await flush()
    expect(scene.state().committed).toEqual({ first: 2, last: 4 })
    scene.setView(viewWith(days.map((d) => ({ ...d, totalRuns: 0, visibleRuns: 0, runsByFamily: [] }))), { range: '30d', indexVersion: 2, asOf: 0 })
    runFrames()
    expect(texts).toContain('0 runs')
    scene.destroy()
  })
})

/* ---------------------------------------------------- the strip and Index -- */

function fakeClient(answer: (request: IndexViewRequest) => Reply<IndexView>) {
  const requests: IndexViewRequest[] = []
  const client = {
    getIndexView: (request: IndexViewRequest) => {
      requests.push(request)
      return Promise.resolve(answer(request))
    },
    getScanStatus: () => Promise.resolve({ ok: true, value: null, meta: { indexVersion: 1, scanning: false, elapsed: 1 } }),
    subscribe: () => () => undefined,
  } as unknown as ReaderClient
  return { client, requests }
}

const ok = (view: IndexView): Reply<IndexView> => ({ ok: true, value: view, meta: { indexVersion: 1, scanning: false, elapsed: 1 } as never })

describe('TimeStrip and the Index', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => fakeContext([], []))
  })

  it('shows the caption, and its handles are sliders that Left, Right, Home and End move', async () => {
    const picks: unknown[] = []
    const days = strip30()
    const view = viewWith(days)
    const meta = { range: '30d' as const, indexVersion: 1, asOf: 0 }
    const { rerender } = render(<TimeStrip view={view} meta={meta} timeZone={UTC} onPick={(p) => picks.push(p)} />)
    expect(screen.getByTestId('strip-caption').textContent).toBe('Oct 23 to Nov 21, 2026')
    const startHandle = screen.getByRole('slider', { name: 'Start date' })
    const endHandle = screen.getByRole('slider', { name: 'End date' })
    expect([startHandle.getAttribute('aria-valuenow'), endHandle.getAttribute('aria-valuenow'), endHandle.getAttribute('aria-valuetext')]).toEqual(['0', '29', 'Nov 21, 2026'])
    fireEvent.keyDown(endHandle, { key: 'ArrowLeft' })
    expect(picks).toEqual([{ firstDay: OCT_23, lastDay: OCT_23 + 28 * DAY }])
    // The reply comes back with that brush; Home and End give the whole range back, which is no brush.
    rerender(<TimeStrip view={viewWith(days, { start: instant(OCT_23), end: instant(OCT_23 + 29 * DAY) })} meta={{ ...meta, indexVersion: 2 }} timeZone={UTC} onPick={(p) => picks.push(p)} />)
    expect(endHandle.getAttribute('aria-valuenow')).toBe('28')
    fireEvent.keyDown(startHandle, { key: 'ArrowRight' })
    expect(picks.at(-1)).toEqual({ firstDay: OCT_23 + DAY, lastDay: OCT_23 + 28 * DAY })
    fireEvent.keyDown(startHandle, { key: 'Home' })
    expect(picks.at(-1)).toBeNull()
    rerender(<TimeStrip view={viewWith(days, { start: instant(OCT_23 + DAY), end: instant(OCT_23 + 29 * DAY) })} meta={{ ...meta, indexVersion: 3 }} timeZone={UTC} onPick={(p) => picks.push(p)} />)
    fireEvent.keyDown(endHandle, { key: 'End' })
    expect(picks.at(-1)).toBeNull()
    await act(flush)
  })

  it('sends the picked days as the brush, and a new range starts with none', async () => {
    // The strip's days as the reader makes them, in the request's zone and for its asOf.
    const daysFor = (r: IndexViewRequest): DailyStripCount[] => {
      const w = windowOf(r.range, Number(r.asOf), r.timeZone, null, null)
      return localDays(r.timeZone, w.start, w.end).map((date) => ({ date: instant(date), totalRuns: 1, visibleRuns: 1, runsByFamily: [{ family: 'claude-opus', count: 1 }] }))
    }
    const f = fakeClient((r) => ok(viewWith(daysFor(r), r.brush, r.range)))
    const { rerender } = render(<IndexScreen client={f.client} range="30d" onOpenSources={() => undefined} />)
    await act(flush)
    expect(f.requests.map((r) => r.brush)).toEqual([null])
    const first = f.requests[0]
    if (first === undefined) throw new Error('no request')
    const days = daysFor(first)
    expect(days).toHaveLength(30)
    await act(async () => {
      fireEvent.keyDown(screen.getByRole('slider', { name: 'End date' }), { key: 'ArrowLeft' })
      await flush()
    })
    // Every day but the last: from the first day's start to the last day's start.
    expect(f.requests.at(-1)?.brush).toEqual({ start: days[0]?.date, end: days[29]?.date })
    rerender(<IndexScreen client={f.client} range="7d" onOpenSources={() => undefined} />)
    await act(flush)
    expect(f.requests.at(-1)?.range).toBe('7d')
    expect(f.requests.at(-1)?.brush).toBeNull()
  })

  it('draws no brush the reader failed to apply, and shows the error', async () => {
    const cancel = vi.spyOn(StripScene.prototype, 'cancelPending')
    // The asks before the pick work; every ask after it fails, the one without a brush too.
    let broken = false
    const f = fakeClient(() => (broken ? { ok: false, error: { kind: 'internal', why: 'disk full' } as never } : ok(viewWith(strip30()))))
    render(<IndexScreen client={f.client} range="all" onOpenSources={() => undefined} />)
    await act(flush)
    const before = f.requests.length
    broken = true
    await act(async () => {
      fireEvent.keyDown(screen.getByRole('slider', { name: 'Start date' }), { key: 'ArrowRight' })
      await flush()
      await flush()
      await flush()
    })
    expect(f.requests[before]?.brush).not.toBeNull()
    expect(cancel).toHaveBeenCalled()
    expect(screen.getByRole('alert')).toBeTruthy()
  })

  it('drops a pick whose ask failed, keeps the error visible across the fallback re-ask, and clears it on the next good ask', async () => {
    let fail = true
    const f = fakeClient((r) => (r.brush !== null && fail ? { ok: false, error: { kind: 'internal', why: 'disk full' } as never } : ok(viewWith(strip30(), r.brush))))
    render(<IndexScreen client={f.client} range="all" onOpenSources={() => undefined} />)
    await act(flush)
    const nudge = async (): Promise<void> => {
      await act(async () => {
        fireEvent.keyDown(screen.getByRole('slider', { name: 'Start date' }), { key: 'ArrowRight' })
        await flush()
        await flush()
        await flush()
      })
    }
    await nudge()
    expect(f.requests.map((r) => r.brush === null)).toEqual([true, false, true])
    expect(screen.getByRole('alert').textContent).toContain('internal')
    fail = false
    await nudge()
    expect(f.requests.map((r) => r.brush === null)).toEqual([true, false, true, false])
    expect(f.requests[3]?.brush).toEqual(f.requests[1]?.brush)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('drops a pick the reader refuses, and asks again without it', async () => {
    const f = fakeClient((r) =>
      r.brush === null ? ok(viewWith(strip30())) : { ok: false, error: { kind: 'invalid-request', field: 'brush', why: 'The brush must lie inside the range' } },
    )
    render(<IndexScreen client={f.client} range="all" onOpenSources={() => undefined} />)
    await act(flush)
    await act(async () => {
      fireEvent.keyDown(screen.getByRole('slider', { name: 'Start date' }), { key: 'ArrowRight' })
      await flush()
      await flush()
    })
    expect(f.requests.map((r) => r.brush === null)).toEqual([true, false, true])
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
