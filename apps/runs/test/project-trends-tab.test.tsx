// @vitest-environment jsdom
// The Trends tab on the real Project route, over the real reader client and the reader's own
// `projectViewOf` and `projectTrendsOf`, with fictional runs. The canvases have a size and a 2D
// context that keeps the lines and circles it was asked to stroke. What else each drew is read from
// its `data-state`.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { duration, modelFamilyOf } from 'agent-logs'
import type { ScanIndexEntry } from 'agent-logs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { assertNoPlanText } from '../../../scripts/app-check-m2/plan-text.ts'
import { App } from '../src/App'
import type { GalaxyFieldState } from '../src/galaxy/galaxy-scene'
import { DOTS_MAX, dotColors, unitsPerDot } from '../src/project/dot-chart'
import type { DotChartState } from '../src/project/dot-chart'
import { SOURCE_GRAYS } from '../src/project/trends-tab'
import type { EventMessage, ProjectTrendsRequest, ProjectViewRequest, ReplyMessage } from '../src/reader/api'
import { readerClient } from '../src/reader/client'
import { checkProjectTrendsRequest, projectTrendsOf } from '../src/reader/project-trends'
import { checkProjectViewRequest, projectViewOf } from '../src/reader/project-view'
import { DAY, entry, HOUR, NO_RATE, priced, PROJECTS, unmeasured, WEB } from './project-fixtures'

const W = 640
const H = 160
const homeZone = process.env['TZ']
/** A Saturday, so the 30 days run Oct 23 to Nov 21. */
const NOW = Date.parse('2026-11-21T18:00:00Z')
const at = (daysAgo: number): number => NOW - daysAgo * DAY

/** One `stroke()`: its pen, and the lines and circles of its path. */
interface Stroke {
  readonly color: string
  readonly width: number
  readonly lines: readonly (readonly [x0: number, y0: number, x1: number, y1: number])[]
  readonly circles: readonly { readonly x: number; readonly y: number; readonly r: number }[]
}
/** What each canvas has stroked since it was last cleared. */
const strokes = new Map<HTMLCanvasElement, Stroke[]>()

function recordingContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  let lines: Stroke['lines'][number][] = []
  let circles: Stroke['circles'][number][] = []
  let pen: readonly [x: number, y: number] = [0, 0]
  const known: Record<string, unknown> = {
    measureText: (text: string) => ({ width: text.length * 7 }),
    clearRect: () => strokes.set(canvas, []),
    beginPath: () => {
      lines = []
      circles = []
    },
    moveTo: (x: number, y: number) => {
      pen = [x, y]
    },
    lineTo: (x: number, y: number) => {
      lines.push([...pen, x, y])
      pen = [x, y]
    },
    arc: (x: number, y: number, r: number) => {
      circles.push({ x, y, r })
    },
    stroke: () => {
      strokes.get(canvas)?.push({ color: String(known['strokeStyle']), width: Number(known['lineWidth']), lines, circles })
    },
  }
  return new Proxy(known, { get: (target, name) => target[String(name)] ?? (() => undefined) }) as unknown as CanvasRenderingContext2D
}

beforeEach(() => {
  process.env['TZ'] = 'UTC'
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  const noDraw = (): undefined => undefined
  strokes.clear()
  const contexts = new Map<HTMLCanvasElement, CanvasRenderingContext2D>()
  const getContext = function (this: HTMLCanvasElement) {
    const context = contexts.get(this) ?? recordingContext(this)
    contexts.set(this, context)
    return context
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(getContext)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(W)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(H)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, W, H))
  vi.stubGlobal('ResizeObserver', class {
    observe = vi.fn()
    unobserve = vi.fn()
    disconnect = vi.fn()
  })
  // Radix Select asks for these; jsdom has none of them.
  Object.assign(Element.prototype, { scrollIntoView: noDraw, hasPointerCapture: () => false, releasePointerCapture: noDraw })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const name of ['scrollIntoView', 'hasPointerCapture', 'releasePointerCapture']) Reflect.deleteProperty(Element.prototype, name)
  if (homeZone === undefined) delete process.env['TZ']
  else process.env['TZ'] = homeZone
})

interface Opened {
  readonly views: ProjectViewRequest[]
  readonly asks: ProjectTrendsRequest[]
  readonly user: ReturnType<typeof userEvent.setup>
  readonly indexChanged: () => void
  readonly failing: { now: boolean }
}

function open(entries: readonly ScanIndexEntry[]): Opened {
  window.history.replaceState(null, '', `#/project/${encodeURIComponent(WEB)}`)
  const views: ProjectViewRequest[] = []
  const asks: ProjectTrendsRequest[] = []
  const failing = { now: false }
  const meta = { indexVersion: 1, scanning: false, elapsed: duration(1) }
  let receive: (message: EventMessage | ReplyMessage) => void
  const client = readerClient({
    onMessage(handler) {
      receive = handler
      return () => undefined
    },
    send(message) {
      if (!('call' in message)) return
      const { id } = message
      if (message.call === 'getProjectView') {
        const request = checkProjectViewRequest(message.params)
        if (!request.ok) throw new Error(request.error.kind)
        views.push(request.value)
        const reply = projectViewOf(request.value, { entries, projects: PROJECTS })
        receive(reply.ok ? { id, ok: true, result: reply.value, meta } : { id, ...reply })
      } else if (message.call === 'getProjectTrends') {
        const request = checkProjectTrendsRequest(message.params)
        if (!request.ok) throw new Error(request.error.kind)
        asks.push(request.value)
        if (failing.now) {
          receive({ id, ok: false, error: { kind: 'internal', why: 'made up' } })
          return
        }
        const reply = projectTrendsOf(request.value, { entries, projects: PROJECTS })
        receive(reply.ok ? { id, ok: true, result: reply.value, meta } : { id, ...reply })
      }
    },
  })
  render(<App reader={{ client, onNote: () => () => undefined }} />)
  return {
    views,
    asks,
    failing,
    user: userEvent.setup(),
    indexChanged: () => {
      receive({ event: { kind: 'index-changed', indexVersion: 2, projectIds: 'all', runIds: 'all' } })
    },
  }
}

const METRICS = ['runs', 'tokens', 'activeHours'] as const
const box = (metric: (typeof METRICS)[number]): HTMLElement => within(screen.getByTestId(`trend-${metric}`)).getByTestId('dot-chart')
const drawn = (metric: (typeof METRICS)[number]): DotChartState => JSON.parse(box(metric).dataset['state'] ?? '{}') as DotChartState
const field = (): GalaxyFieldState => JSON.parse(screen.getByTestId('galaxy-field').dataset['state'] ?? '{}') as GalaxyFieldState
const HINT = 'Hover a day, click to keep it, or use ←/→'
const readout = (): string => screen.getByTestId('trend-readout').textContent
const headings = (): string[] => METRICS.map((m) => within(screen.getByTestId(`trend-${m}`)).getByRole('heading').textContent)

async function openTrends(opened: Opened, buckets = 30): Promise<void> {
  await opened.user.click(await screen.findByRole('tab', { name: 'Trends' }))
  await waitFor(() => {
    expect(drawn('runs').columns).toHaveLength(buckets)
  })
}
/** The pointer over column `i` of a chart. */
const hover = (metric: (typeof METRICS)[number], i: number): void => {
  fireEvent.pointerMove(box(metric), { clientX: drawn(metric).columns[i]?.x ?? 0, clientY: 60 })
}

/** A real click on column `i`: the pointer gets there, then the press takes the focus. */
const clickDay = async (opened: Opened, metric: (typeof METRICS)[number], i: number): Promise<void> => {
  hover(metric, i)
  await opened.user.pointer({ keys: '[MouseLeft]', target: box(metric), coords: { clientX: drawn(metric).columns[i]?.x ?? 0, clientY: 60 } })
}
/** The lines on a chart's upper canvas. */
const crosshairs = (metric: (typeof METRICS)[number]): Stroke[] => {
  const upper = box(metric).querySelectorAll('canvas')[1]
  return upper === undefined ? [] : (strokes.get(upper) ?? [])
}
/** The white circles stroked in the galaxy. */
const whiteRings = (): Stroke['circles'] =>
  [...strokes].filter(([canvas]) => screen.getByTestId('galaxy-field').contains(canvas))
    .flatMap(([, drew]) => drew.filter((s) => s.color === '#FFFFFF' && s.width === 1.5).flatMap((s) => s.circles))

it('asks for trends only when the tab opens, a control changes or the index does', async () => {
  const opened = open([entry(at(1))])
  await screen.findByLabelText('EST.: $1.00')
  act(opened.indexChanged)
  expect(opened.asks).toEqual([])
  await openTrends(opened)
  hover('runs', 28)
  expect(opened.asks.map((a) => [a.range, a.granularity, a.splitBy])).toEqual([['30d', 'day', 'model']])
  vi.setSystemTime(NOW + DAY)
  await opened.user.click(screen.getByRole('tab', { name: 'per week' }))
  await opened.user.click(screen.getByRole('combobox', { name: 'Split by' }))
  await opened.user.click(screen.getByRole('option', { name: 'source' }))
  for (const ask of opened.asks) expect(ask).toMatchObject({ asOf: NOW })

  await opened.user.click(screen.getByText('7d'))
  await waitFor(() => {
    expect(opened.asks).toHaveLength(4)
  })
  expect(opened.asks.at(-1)).toMatchObject({ range: '7d', asOf: NOW + DAY })

  vi.setSystemTime(NOW + 2 * DAY)
  act(opened.indexChanged)
  await waitFor(() => {
    expect(opened.asks.at(-1)).toMatchObject({ range: '7d', asOf: NOW + 2 * DAY })
  })
  expect(opened.asks.slice(1).map((a) => [a.range, a.granularity, a.splitBy])).toEqual([
    ['30d', 'week', 'model'], ['30d', 'week', 'source'], ['7d', 'week', 'source'], ['7d', 'week', 'source'],
  ])

  await opened.user.click(screen.getByText('All'))
  await waitFor(() => {
    expect(opened.asks).toHaveLength(6)
  })
  expect(opened.asks.at(-1)).toMatchObject({ range: 'all', asOf: NOW + 2 * DAY })
  await opened.user.click(screen.getByRole('tab', { name: 'Totals & runs' }))
  vi.setSystemTime(NOW + 3 * DAY)
  await openTrends(opened, 4)
  expect(opened.asks.at(-1)).toMatchObject({ range: 'all', asOf: NOW + 2 * DAY })
})

it.each([
  { range: '30d', before: '2026-11-21T23:59:00Z', after: '2026-11-22T00:01:00Z', run: '2026-10-23T12:00:00Z', buckets: 30 },
  { range: '7d', before: '2026-11-21T23:59:00Z', after: '2026-11-22T00:01:00Z', run: '2026-11-15T12:00:00Z', buckets: 7 },
  { range: '24h', before: '2026-11-21T23:59:00Z', after: '2026-11-22T00:01:00Z', run: '2026-11-21T00:00:00Z', buckets: 2 },
])('keeps the displayed $range window when opening Trends after a rollover', async ({ range, before, after, run, buckets }) => {
  vi.setSystemTime(new Date(before))
  const opened = open([entry(Date.parse(run))])
  if (range !== '30d') await opened.user.click(screen.getByText(range))
  await screen.findByLabelText('EST.: $1.00')
  vi.setSystemTime(new Date(after))
  await openTrends(opened, buckets)
  expect(field().dots).toBe(1)
  expect(drawn('runs').columns.map((column) => column.value)).toContain(1)
  expect(opened.asks[0]).toMatchObject({ ...opened.views.at(-1), asOf: Date.parse(before) })

  act(opened.indexChanged)
  await waitFor(() => {
    expect(field().dots).toBe(0)
    expect(drawn('runs').columns.map((column) => column.value)).toEqual(Array<number>(buckets).fill(0))
  })
  expect(opened.asks.at(-1)).toMatchObject({ ...opened.views.at(-1), asOf: Date.parse(after) })
})

it('draws all 30 days with each chart on its own figures, and keeps a busy day on the chart', async () => {
  const busy = Array.from({ length: 47 }, (_, i) => entry(at(3) + i, { tokensTotal: 9_000_000, activeDuration: duration(2 * HOUR) }))
  const long = entry(at(10), { tokensTotal: 1_000, activeDuration: duration(70 * HOUR) })
  await openTrends(open([...busy, long]))
  const [runs, tokens, active] = METRICS.map(drawn)
  expect(runs?.columns[26]).toMatchObject({ value: 47, dots: 10 })
  expect(tokens?.columns[26]).toMatchObject({ value: 423_000_000, dots: 9 })
  expect(active?.columns[26]).toMatchObject({ value: 94 * HOUR, dots: 10 })
  expect([runs, tokens, active].map((c) => c?.columns[19]?.dots)).toEqual([1, 1, 7])
  for (const c of [runs, tokens, active]) expect(c?.highest).toBeGreaterThanOrEqual(c?.plotTop ?? Infinity)
  screen.getByText('1 dot = 5 runs')
})

it('moves one crosshair over all three charts, reads the day and rings its runs in the galaxy', async () => {
  const opened = open([
    entry(at(7), { tokensTotal: 12_000_000, activeDuration: duration(2 * HOUR), costEstimate: priced(30) }),
    entry(at(7) + 1, { tokensTotal: 1_000_000, activeDuration: duration(24 * 60_000), costEstimate: priced(8) }),
    entry(at(2)),
  ])
  await openTrends(opened)
  expect(readout()).toBe(HINT)
  hover('tokens', 22)
  expect(readout()).toBe('Nov 14 · 2 runs · 13.0M tok · 2h 24m active · Est. $38.00')
  await waitFor(() => {
    const lines = METRICS.map((m) => drawn(m).crosshairX)
    expect(new Set(lines).size).toBe(1)
    expect(Math.abs((lines[0] ?? 0) - (drawn('runs').columns[22]?.x ?? 0))).toBeLessThan(1)
    expect(field().matchedRings).toBe(2)
  })
  // The strokes themselves: a line up the whole plot of each chart, and a white ring per run.
  for (const metric of METRICS) {
    const { columns, highest, plotTop, crosshairX } = drawn(metric)
    const [line, ...others] = crosshairs(metric)
    expect(others).toEqual([])
    expect(line).toMatchObject({ color: '#FFFFFF', width: 1, circles: [] })
    expect(line?.lines).toHaveLength(1)
    const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = line?.lines[0] ?? []
    expect([x0, x1]).toEqual([crosshairX, crosshairX])
    const baseline = highest + Math.max(...columns.map((c) => c.dots)) * 7
    expect(Math.min(y0, y1)).toBeLessThanOrEqual(plotTop)
    expect(Math.max(y0, y1)).toBe(baseline)
  }
  expect(whiteRings()).toHaveLength(2)
  expect(new Set(whiteRings().map(({ x, y }) => `${String(x)},${String(y)}`)).size).toBe(2)
  for (const { r } of whiteRings()) expect(r).toBeGreaterThan(3)
  expect(field()).toMatchObject({ searchActive: false, dots: 3 })
  fireEvent.pointerLeave(box('tokens'))
  expect(readout()).toBe(HINT)
  await waitFor(() => {
    expect(METRICS.map((m) => drawn(m).crosshairX)).toEqual([null, null, null])
    expect(field().matchedRings).toBe(0)
  })
  expect(METRICS.flatMap(crosshairs)).toEqual([])
  expect(whiteRings()).toEqual([])
})

it('steps day by day with the arrow keys, says each day in a live region, and lets go on blur', async () => {
  const opened = open([entry(at(0)), entry(at(1)), entry(at(1))])
  await openTrends(opened)
  const live = screen.getByTestId('trend-readout')
  expect(live.getAttribute('aria-live')).toBe('polite')
  box('runs').focus()
  await opened.user.keyboard('{ArrowLeft}')
  expect(live.textContent).toMatch(/^Nov 21 · 1 run · /)
  await opened.user.keyboard('{ArrowLeft}')
  expect(live.textContent).toMatch(/^Nov 20 · 2 runs · /)
  await opened.user.keyboard('{ArrowLeft}')
  expect(live.textContent).toBe('Nov 19 · 0 runs')
  await opened.user.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}')
  expect(live.textContent).toMatch(/^Nov 21 · /)
  await opened.user.keyboard('{Home}')
  expect(live.textContent).toBe('Oct 23 · 0 runs')
  await opened.user.keyboard('{ArrowLeft}')
  expect(live.textContent).toBe('Oct 23 · 0 runs')
  await opened.user.keyboard('{End}')
  expect(live.textContent).toMatch(/^Nov 21 · 1 run · /)
  await opened.user.keyboard('{ArrowLeft}')
  expect(live.textContent).toMatch(/^Nov 20 · /)
  await opened.user.tab()
  expect(live.textContent).toMatch(/^Nov 20 · /)
  act(() => {
    box('tokens').blur()
  })
  expect(live.textContent).toBe(HINT)
})

it('keeps a clicked day while the pointer crosses the charts to the galaxy, until another pick or blur', async () => {
  const opened = open([entry(at(0)), entry(at(1)), entry(at(1)), entry(at(8))])
  await openTrends(opened)
  await clickDay(opened, 'runs', 28)
  for (let i = 27; i >= 0; i -= 1) {
    hover('runs', i)
    expect(readout()).toMatch(/^Nov 20 · 2 runs · /)
  }
  // Out through another chart, and off the charts.
  hover('tokens', 5)
  fireEvent.pointerLeave(box('tokens'))
  expect(readout()).toMatch(/^Nov 20 · 2 runs · /)
  await waitFor(() => {
    expect(field().matchedRings).toBe(2)
  })
  await clickDay(opened, 'activeHours', 21)
  expect(readout()).toMatch(/^Nov 13 · 1 run · /)
  // The arrow keys go on from the clicked day, and the day they reach is kept too.
  await opened.user.keyboard('{ArrowRight}')
  expect(readout()).toBe('Nov 14 · 0 runs')
  hover('activeHours', 3)
  fireEvent.pointerLeave(box('activeHours'))
  expect(readout()).toBe('Nov 14 · 0 runs')
  act(() => {
    box('activeHours').blur()
  })
  expect(readout()).toBe(HINT)
  hover('runs', 28)
  expect(readout()).toMatch(/^Nov 20 · /)
})

it('follows the pointer over a focused chart until a day is picked', async () => {
  const opened = open([entry(at(1))])
  await openTrends(opened)
  act(() => {
    box('runs').focus()
  })
  hover('runs', 28)
  expect(readout()).toMatch(/^Nov 20 · 1 run · /)
  hover('runs', 27)
  expect(readout()).toBe('Nov 19 · 0 runs')
  fireEvent.pointerLeave(box('runs'))
  expect(readout()).toBe(HINT)
})

it('keeps a clicked day over a refresh, and follows the pointer again once the day is off the charts', async () => {
  const opened = open([entry(at(29)), entry(at(1))])
  await openTrends(opened)
  await clickDay(opened, 'runs', 0)
  expect(readout()).toMatch(/^Oct 23 · 1 run · /)
  act(opened.indexChanged)
  await waitFor(() => {
    expect(opened.asks).toHaveLength(2)
    expect(readout()).toMatch(/^Oct 23 · 1 run · /)
  })
  vi.setSystemTime(NOW + DAY)
  act(opened.indexChanged)
  await waitFor(() => {
    expect(drawn('runs').columns.at(-1)?.start).toBe(Date.parse('2026-11-22T00:00:00Z'))
  })
  expect(readout()).toBe(HINT)
  hover('runs', 27)
  expect(readout()).toMatch(/^Nov 20 · 1 run · /)
})

it('names weeks in the headings and the readout', async () => {
  const opened = open([entry(at(0)), entry(at(2)), entry(at(9))])
  await openTrends(opened)
  expect(headings()).toEqual(['RUNS PER DAY', 'TOKENS PER DAY', 'ACTIVE HOURS PER DAY'])
  await opened.user.click(screen.getByRole('tab', { name: 'per week' }))
  await waitFor(() => {
    expect(drawn('runs').columns).toHaveLength(5)
  })
  expect(headings()).toEqual(['RUNS PER WEEK', 'TOKENS PER WEEK', 'ACTIVE HOURS PER WEEK'])
  hover('activeHours', 4)
  expect(readout()).toMatch(/^Week of Nov 16 · 2 runs · /)
  expect(screen.getByRole('region', { name: 'Trends' }).textContent).not.toMatch(/window %|plan/i)
})

it('colors models by their swatches and sources by four grays only', async () => {
  const sources = ['laptop', 'laptop', 'desktop', 'ci', 'build-box', 'spare']
  const opened = open(sources.map((sourceLabel, i) => entry(at(i), { sourceLabel, primaryModel: i === 0 ? 'claude-sonnet-5' : 'claude-opus-5' })))
  await openTrends(opened)
  const legend = (name: string) => within(screen.getByRole('list', { name })).getAllByRole('listitem').map((item) => item.textContent)
  expect(legend('Models')).toEqual([modelFamilyOf('claude-opus-5'), modelFamilyOf('claude-sonnet-5')])
  expect(new Set(drawn('runs').colors)).toEqual(new Set(['#A78BFA', '#38BDF8']))
  const trigger = screen.getByRole('combobox', { name: 'Split by' })
  trigger.focus()
  await opened.user.keyboard('{Enter}{ArrowDown}{Enter}')
  await screen.findByRole('list', { name: 'Sources' })
  // Written out: a color here means a model, so no step may be anything but this gray.
  expect(SOURCE_GRAYS).toEqual(['#D4D8E0', '#9AA1AD', '#6B7280', '#4B5260'])
  // Five sources: the two with the fewest runs share the last gray and one label.
  expect(legend('Sources')).toEqual(['laptop', 'build-box', 'ci', '2 more'])
  await waitFor(() => {
    for (const metric of METRICS) expect(new Set(drawn(metric).colors)).toEqual(new Set(SOURCE_GRAYS))
  })
})

it('never shows unmeasured tokens or cost as zero', async () => {
  const opened = open([unmeasured(at(1)), entry(at(2)), entry(at(2), { costEstimate: NO_RATE })])
  await openTrends(opened)
  hover('tokens', 28)
  expect(readout()).toBe('Nov 20 · 1 run · tokens unmeasured · 30s active · Est. — (unmeasured)')
  expect(drawn('tokens').columns[28]).toMatchObject({ dots: 0, unmeasured: true })
  expect(drawn('tokens').columns[26]).toMatchObject({ dots: 0, unmeasured: false })
  hover('tokens', 27)
  expect(readout()).toBe('Nov 19 · 2 runs · 2.0K tok · 1m active · Est. $1.00+ (1 unpriced)')
})

it('says so when the period is empty, and when the reader fails, then recovers', async () => {
  const opened = open([entry(at(90))])
  await openTrends(opened)
  expect(screen.getAllByText('No runs in period')).toHaveLength(3)
  opened.failing.now = true
  act(opened.indexChanged)
  expect((await screen.findByRole('alert')).textContent).toBe('Could not load trends (internal).')
  opened.failing.now = false
  act(opened.indexChanged)
  await waitFor(() => {
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

it.each(['clicked', 'arrowed to', 'hovered'] as const)('lets go of a day %s before the reader failed', async (how) => {
  const opened = open([entry(at(1))])
  await openTrends(opened)
  if (how === 'clicked') await clickDay(opened, 'runs', 28)
  if (how === 'hovered') hover('runs', 28)
  if (how === 'arrowed to') {
    box('runs').focus()
    await opened.user.keyboard('{ArrowLeft}{ArrowLeft}')
  }
  expect(readout()).toMatch(/^Nov 20 · 1 run · /)
  opened.failing.now = true
  act(opened.indexChanged)
  await screen.findByRole('alert')
  opened.failing.now = false
  act(opened.indexChanged)
  await waitFor(() => {
    expect(drawn('runs').columns[28]?.value).toBe(1)
  })
  expect(METRICS.map(box)).not.toContain(document.activeElement)
  expect(readout()).toBe(HINT)
  await waitFor(() => {
    expect(field().matchedRings).toBe(0)
    expect(METRICS.map((m) => drawn(m).crosshairX)).toEqual([null, null, null])
  })
  // The charts still work: a new click is kept.
  await clickDay(opened, 'runs', 28)
  hover('runs', 3)
  expect(readout()).toMatch(/^Nov 20 · 1 run · /)
})

it('names the week in the hint', async () => {
  const opened = open([entry(at(1))])
  await openTrends(opened)
  await opened.user.click(screen.getByRole('tab', { name: 'per week' }))
  expect(readout()).toBe('Hover a week, click to keep it, or use ←/→')
})

it('takes the rings off when the tab closes', async () => {
  const opened = open([entry(at(1))])
  await openTrends(opened)
  hover('runs', 28)
  await waitFor(() => {
    expect(field().matchedRings).toBe(1)
  })
  await opened.user.click(screen.getByRole('tab', { name: 'Totals & runs' }))
  await waitFor(() => {
    expect(field().matchedRings).toBe(0)
  })
})

describe('the app check for plan text', () => {
  const drawer = (): HTMLElement => screen.getByLabelText('Project details')
  /** The check on this drawer: Playwright's `evaluate` hands the function the element. */
  const check = () => assertNoPlanText({ evaluate: (read) => Promise.resolve(read(drawer())) })
  const planned = () => open([entry(at(1), { title: 'Plan the cutover', sourceLabel: 'plan-box', primaryModel: 'made-up-plan-model' })])

  it('allows the word in a source, a model or a run title', async () => {
    const opened = planned()
    const segment = await screen.findByText('made-up-plan-model 1')
    // jsdom has no layout, so the virtual table draws no row of its own.
    const row = drawer().querySelector('tbody')?.insertRow()
    if (row !== undefined) row.insertCell().textContent = 'Plan the cutover'
    expect(drawer().contains(segment)).toBe(true)
    expect(drawer().textContent).toContain('Plan the cutover')
    await check()
    await openTrends(opened)
    await screen.findByText('made-up-plan-model')
    await check()
    screen.getByRole('combobox', { name: 'Split by' }).focus()
    await opened.user.keyboard('{Enter}{ArrowDown}{Enter}')
    await screen.findByText('plan-box')
    await check()
    // It reads a copy, so the drawer on show keeps its labels.
    screen.getByText('plan-box')
  })

  it.each(['plan 40%', 'Window %'])('still rejects %s in the app’s own text', async (text) => {
    await openTrends(planned())
    for (const place of [screen.getByTestId('trend-readout'), within(screen.getByTestId('trend-runs')).getByRole('heading'), drawer()]) {
      const extra = place.appendChild(document.createElement('span'))
      extra.textContent = text
      await expect(check()).rejects.toThrow('plan')
      extra.remove()
    }
    await check()
  })
})

describe('the scale', () => {
  it('fits any figure in the tallest column', () => {
    for (const metric of METRICS) {
      for (let max = 1; max < 1e13; max = Math.ceil(max * 1.7)) expect(Math.ceil(max / unitsPerDot(metric, max))).toBeLessThanOrEqual(DOTS_MAX)
      expect(unitsPerDot(metric, 0)).toBeGreaterThan(0)
    }
    expect([15, 16, 47, 151].map((n) => unitsPerDot('runs', n))).toEqual([1, 2, 5, 20])
    expect([HOUR, 3 * HOUR, 30 * HOUR].map((n) => unitsPerDot('activeHours', n) / 60_000)).toEqual([6, 12, 120])
  })

  it('stacks dots by share, from the bottom up', () => {
    const slice = (color: string, value: number) => ({ key: color, color, value })
    expect(dotColors([slice('a', 3), slice('b', 2)], 1)).toEqual(['a', 'a', 'a', 'b', 'b'])
    expect(dotColors([slice('a', 30), slice('b', 11)], 10)).toEqual(['a', 'a', 'a', 'b', 'b'])
    expect(dotColors([slice('a', 0), slice('b', 1)], 10)).toEqual(['b'])
    expect(dotColors([], 1)).toEqual([])
  })
})
