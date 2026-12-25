// @vitest-environment jsdom
// Compare's galaxies, daily charts and mix bars on the real route, over the real reader client and
// the reader's own `compareViewOf`, with fictional runs. The canvases have a size and a 2D context
// that draws nothing; what each drew is read from its `data-state`.

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { duration, instant } from 'agent-logs'
import type { ScanIndexEntry } from 'agent-logs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { App } from '../src/App'
import { sparkShape } from '../src/compare/sparkline'
import type { SparklineState } from '../src/compare/sparkline'
import type { EventMessage, ReplyMessage } from '../src/reader/api'
import { readerClient } from '../src/reader/client'
import { checkCompareViewRequest, compareViewOf } from '../src/reader/compare-view'
import { hashOf } from '../src/routes'
import { entry, HOUR, PROJECTS, tools, unmeasured, WEB } from './project-fixtures'

const W = 300
const H = 260
const day = (d: number, h = 0): number => new Date(2026, 10, d, h).getTime()

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: day(21, 12) })
  const noDraw = (): undefined => undefined
  const context = new Proxy<Record<string, unknown>>({ measureText: (text: string) => ({ width: text.length * 7 }) }, {
    get: (target, name) => target[String(name)] ?? noDraw,
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(W)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(H)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, W, H))
  vi.stubGlobal('ResizeObserver', class {
    observe = vi.fn()
    unobserve = vi.fn()
    disconnect = vi.fn()
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

type Days = readonly [number, number]
const SCOPED = '#/compare/' + encodeURIComponent(WEB)

const range = ([first, end]: Days) => ({ start: instant(day(first)), end: instant(day(end)) })
/** The address of two periods, each given as its first November day and the day after its last. */
const compareHash = (a: Days, b: Days): string => hashOf({ screen: 'compare', projectId: WEB, periods: { periodA: range(a), periodB: range(b) } })

function mount(entries: readonly ScanIndexEntry[], hash = SCOPED): void {
  window.history.replaceState(null, '', hash)
  let hear: (message: ReplyMessage | EventMessage) => void = () => undefined
  const client = readerClient({
    onMessage(handler) {
      hear = handler
      return () => undefined
    },
    send(message) {
      if ('cancel' in message) return
      const { id, call, params } = message
      if (call !== 'getCompareView') {
        hear({ id, ok: false, error: { kind: 'invalid-request', field: 'call', why: 'unused in comparison fixture' } })
        return
      }
      const request = checkCompareViewRequest(params)
      if (!request.ok) throw new Error(request.error.kind)
      const reply = compareViewOf(request.value, { entries, projects: PROJECTS })
      hear(reply.ok ? { id, ok: true, result: reply.value, meta: { indexVersion: 1, scanning: false, elapsed: duration(1) } } : { id, ...reply })
    },
  })
  render(<App reader={{ client, onNote: () => () => undefined }} />)
}

const OPUS = { primaryModel: 'claude-opus-5' }
const LUNA = { primaryModel: 'gpt-6-luna' }
/** A week of mostly opus, then a week of mostly luna. */
const moved = (): ScanIndexEntry[] => [
  ...[8, 9, 10].map((d) => entry(day(d, 9), OPUS)), entry(day(11, 9), LUNA),
  entry(day(15, 9), OPUS), ...[16, 17, 18].map((d) => entry(day(d, 9), LUNA)),
]

describe('the mix bars', () => {
  const bars = (title: string): (string | null)[][] =>
    within(screen.getByRole('region', { name: title })).getAllByRole('list')
      .map((bar) => within(bar).getAllByRole('listitem').map((segment) => segment.textContent))

  it('puts the periods one above the other with the models in one order, so a move shows', async () => {
    mount(moved())
    await screen.findByRole('region', { name: 'MODEL MIX' })
    expect(bars('MODEL MIX')).toEqual([
      ['claude-opus-5 75%', 'gpt-6-luna 25%'],
      ['claude-opus-5 25%', 'gpt-6-luna 75%'],
    ])
    const panel = within(screen.getByRole('region', { name: 'MODEL MIX' }))
    expect(panel.getByRole('region', { name: 'Nov 8 – 14' })).toBeTruthy()
    expect(panel.getByRole('region', { name: 'Nov 15 – 21' })).toBeTruthy()
  })

  it('names tools by category, with sub-agent calls under Other', async () => {
    mount([
      entry(day(9), { toolCounts: tools({ Read: 4, Command: 3, Edit: 2, Web: 1 }) }),
      entry(day(16), { toolCounts: tools({ Read: 1, Agent: 1, Other: 2 }) }),
    ])
    await screen.findByRole('region', { name: 'TOOL MIX' })
    expect(bars('TOOL MIX')).toEqual([['Read 40%', 'Command 30%', 'Edit 20%', 'Web 10%'], ['Read 25%', 'Other 75%']])
  })

  it('says so when a period has no runs or no steps', async () => {
    mount([entry(day(9), { toolCounts: tools() })])
    await screen.findByRole('region', { name: 'MODEL MIX' })
    expect(screen.getByRole('region', { name: 'MODEL MIX' }).textContent).toContain('No runs in this period')
    expect(within(screen.getByRole('region', { name: 'TOOL MIX' })).getAllByText('No steps recorded')).toHaveLength(2)
  })
})

describe('the daily charts', () => {
  const ROWS = ['runs', 'tokens', 'active', 'est. $', 'waited on you']
  const charts = (): HTMLElement[] => screen.getAllByTestId('sparkline')
  const drawn = (row: string): SparklineState => JSON.parse(charts()[ROWS.indexOf(row)]?.dataset['state'] ?? '{}') as SparklineState
  const round = (spans: readonly (readonly number[])[]): number[][] => spans.map((span) => span.map(Math.round))
  const ready = (): Promise<HTMLElement[]> => screen.findAllByTestId('sparkline')

  it.each<[string, Days, Days, number[], number[], number[]]>([
    ['touch', [8, 15], [15, 22], [0, 150], [150, 300], [150]],
    ['leave a gap', [1, 4], [8, 11], [0, 90], [210, 300], [90, 210]],
    ['overlap', [1, 8], [4, 11], [0, 210], [90, 300], [90, 210]],
    ['come in the other order', [8, 11], [1, 4], [210, 300], [0, 90], [90, 210]],
    ['sit one inside the other', [4, 6], [1, 11], [90, 150], [0, 300], [90, 150]],
  ])('shades each period where it is when they %s', async (_name, a, b, bandA, bandB, edges) => {
    mount(moved(), compareHash(a, b))
    await ready()
    expect(charts()).toHaveLength(5)
    for (const row of ROWS) {
      const { edges: at, ...state } = drawn(row)
      expect(round([state.bandA, state.bandB, at])).toEqual([bandA, bandB, edges])
    }
  })

  it('dims the days of a gap, which belong to neither period', async () => {
    mount([], compareHash([1, 4], [8, 11]))
    await ready()
    expect(drawn('runs').dots.map((d) => d.inside)).toEqual([true, true, true, false, false, false, false, true, true, true])
  })

  it('keeps the shading on whole days across a clock change', () => {
    vi.stubEnv('TZ', 'America/New_York')
    // Clocks go back on Nov 1, 2026, which lasts 25 hours.
    const at = (d: number) => instant(new Date(2026, 10, d).getTime())
    const points = [0, 1].map((d) => ({ date: at(d), value: 1 }))
    const shape = sparkShape(points, { start: at(0), end: at(1) }, { start: at(1), end: at(2) }, 100)
    expect([shape.bandA, shape.bandB, shape.edges]).toEqual([[0, 50], [50, 100], [50]])
    vi.unstubAllEnvs()
  })

  it('draws an unmeasured series as one dashed line with no dots', async () => {
    mount([unmeasured(day(9, 9)), unmeasured(day(16, 9))])
    await ready()
    for (const row of ['tokens', 'est. $']) {
      expect(drawn(row)).toMatchObject({ dots: [], dashes: [[0, W]] })
      expect(charts()[ROWS.indexOf(row)]?.getAttribute('aria-label')).toBe(row + ' per day: unmeasured')
    }
    expect(drawn('runs')).toMatchObject({ dashes: [] })
    expect(drawn('runs').dots).toHaveLength(14)
  })

  it('leaves only the unmeasured days of a series without a dot', async () => {
    mount([entry(day(9, 9)), unmeasured(day(10, 9)), unmeasured(day(11, 9))])
    await ready()
    const { dots, dashes } = drawn('tokens')
    expect(dots).toHaveLength(12)
    expect(round(dashes)).toEqual([[43, 86]])
    expect(charts()[1]?.getAttribute('aria-label')).toBe('tokens per day: low 0 tok, high 1,000 tok, 2 days unmeasured, no change figure between the periods')
  })

  it('sits days without runs flat on the baseline', async () => {
    mount([])
    await ready()
    expect(drawn('runs').empty).toBe(true)
    expect(new Set(drawn('runs').dots.map((d) => d.y))).toEqual(new Set([22]))
  })

  it.each([[4, 1, 'good', '75% lower'], [1, 4, 'bad', '300% higher']] as const)('tints only the wait row (%ih, then %ih)', async (before, after, tone, words) => {
    mount([
      entry(day(9, 9), { waitCount: 1, totalWaitDuration: duration(before * HOUR) }),
      entry(day(16, 9), { waitCount: 1, totalWaitDuration: duration(after * HOUR) }),
    ])
    await ready()
    expect(ROWS.map((row) => drawn(row).tone)).toEqual(['neutral', 'neutral', 'neutral', 'neutral', tone])
    expect(charts()[4]?.getAttribute('aria-label')).toBe(`waited on you per day: low 0h, high 4h, ${words} in Period B`)
  })

  it('reads a day under the pointer, and says when it was not measured', async () => {
    mount([entry(day(9, 9)), unmeasured(day(16, 9))])
    const [, , , cost] = await ready()
    if (cost === undefined) throw new Error('No est. $ chart')
    // Fourteen days over 300 px, Nov 8 first.
    fireEvent.pointerMove(cost, { clientX: 30, clientY: 10 })
    expect(screen.getByTestId('tooltip').textContent).toBe('Nov 9: Est. $1.00')
    fireEvent.pointerMove(cost, { clientX: 180, clientY: 10 })
    expect(screen.getByTestId('tooltip').textContent).toBe('Nov 16: unmeasured')
    fireEvent.pointerLeave(cost)
    expect(screen.queryByTestId('tooltip')).toBeNull()
  })
})
