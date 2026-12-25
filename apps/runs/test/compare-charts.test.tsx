// @vitest-environment jsdom
// Compare's galaxies, daily charts and mix bars on the real route, over the real reader client and
// the reader's own `compareViewOf`, with fictional runs. The canvases have a size and a 2D context
// that draws nothing; what each drew is read from its `data-state`.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { duration, instant } from 'agent-logs'
import type { ScanIndexEntry } from 'agent-logs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { App } from '../src/App'
import { compareColorOf, compareModelColors, EXTRA_MODEL_COLORS } from '../src/compare/model-colors'
import { ALPHA_STEPS, alphaStepIndex } from '../src/canvas'
import { sparkShape } from '../src/compare/sparkline'
import type { SparklineState } from '../src/compare/sparkline'
import type { GalaxyFieldState } from '../src/galaxy/galaxy-scene'
import { brightnessOf } from '../src/galaxy/layout'
import type { EventMessage, ReplyMessage } from '../src/reader/api'
import { readerClient } from '../src/reader/client'
import { checkCompareViewRequest, compareViewOf } from '../src/reader/compare-view'
import { hashOf } from '../src/routes'
import { MODEL_PALETTE, SURFACES } from '../src/tokens/tokens'
import { apart, blend, deltaE2000 } from './color-distance'
import { billing, entry, HOUR, PROJECTS, tools, unmeasured, WEB } from './project-fixtures'

const W = 300
const H = 260
const day = (d: number, h = 0): number => new Date(2026, 10, d, h).getTime()

const fills = new WeakMap<HTMLCanvasElement, Set<string>>()
const AMBER = '#e5a13c'

beforeEach(() => {
  document.documentElement.style.setProperty('--rx-model-luna', AMBER)
  vi.useFakeTimers({ toFake: ['Date'], now: day(21, 12) })
  const noDraw = (): undefined => undefined
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    const colors = new Set<string>()
    fills.set(this, colors)
    const drawing = {
      fillStyle: '',
      fill() { colors.add(drawing.fillStyle) },
      measureText: (text: string) => ({ width: text.length * 7 }),
    }
    return new Proxy<Record<string, unknown>>(drawing, {
      get: (target, name) => target[String(name)] ?? noDraw,
    }) as unknown as CanvasRenderingContext2D
  })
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
  for (const token of SWATCHES.keys()) document.documentElement.style.removeProperty(token)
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
/** The app's six model swatches, token to hex. */
const SWATCHES = new Map<string, string>(MODEL_PALETTE.tokens.map(({ name, value }) => [name, value]))
/** A week of mostly opus, then a week of mostly luna. */
const moved = (): ScanIndexEntry[] => [
  ...[8, 9, 10].map((d) => entry(day(d, 9), OPUS)), entry(day(11, 9), LUNA),
  entry(day(15, 9), OPUS), ...[16, 17, 18].map((d) => entry(day(d, 9), LUNA)),
]

describe('the model colors', () => {
  const DEFAULTS = [...SWATCHES.values()]
  const mixOf = (counts: Readonly<Record<string, number>>) => {
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0)
    return Object.entries(counts).map(([family, runCount]) => ({ family, models: [family], runCount, sharePercent: 100 * runCount / total }))
  }
  const colorsOf = (a: Readonly<Record<string, number>>, b: Readonly<Record<string, number>>): Map<string, string> => {
    const overrides = compareModelColors({ modelMixA: mixOf(a), modelMixB: mixOf(b) })
    return new Map(Object.keys({ ...a, ...b }).map((family) => {
      const color = compareColorOf(family, overrides)
      const token = /^var\((--rx-model-\w+)\)$/.exec(color)?.[1]
      return [family, SWATCHES.get(token ?? '') ?? color]
    }))
  }

  it('measures distance as the published CIEDE2000 pairs do', () => {
    expect(deltaE2000([50, 2.6772, -79.7751], [50, 0, -82.7485])).toBeCloseTo(2.0425, 4)
    expect(deltaE2000([50, 2.5, 0], [73, 25, -18])).toBeCloseTo(27.1492, 4)
    expect(deltaE2000([2.0776, 0.0795, -1.135], [0.9033, -0.0636, -0.5514])).toBeCloseTo(0.9082, 4)
  })

  it('keeps every extra color clear of the six swatches and of the others', () => {
    expect(DEFAULTS).toHaveLength(6)
    for (const [i, extra] of EXTRA_MODEL_COLORS.entries()) {
      for (const other of [...DEFAULTS, ...EXTRA_MODEL_COLORS.slice(0, i)]) expect(apart(extra, other), `${extra} beside ${other}`).toBeGreaterThan(20)
    }
  })

  it('keeps an aged dot of one color from passing for a new dot of another', () => {
    const field = SURFACES.tokens.find(({ name }) => name === '--rx-bg-field')?.value ?? ''
    const faintest = alphaStepIndex(brightnessOf(1))
    expect(faintest).toBeLessThan(ALPHA_STEPS)
    const all = [...DEFAULTS, ...EXTRA_MODEL_COLORS]
    for (const aged of all) {
      for (let step = faintest; step < ALPHA_STEPS; step += 1) {
        const seen = blend(aged, field, step / ALPHA_STEPS)
        for (const fresh of all) {
          if (fresh !== aged) expect(apart(seen, fresh), `${aged} at ${String(step)}/${String(ALPHA_STEPS)} beside ${fresh}`).toBeGreaterThan(14)
        }
      }
    }
  })

  it.each([
    ['two opus and two sol versions', ['claude-opus-4-8', 'claude-opus-5', 'gpt-6.1-sol', 'gpt-6.2-sol']],
    ['three amber models beside a sol', ['gpt-5.1', 'gpt-5.2', 'gpt-5.3', 'gpt-6.1-sol']],
    ['gray models beside every swatch', ['claude-fable-5', 'claude-haiku-5-5', 'claude-mythos-5', 'claude-opus-5', 'claude-sonnet-5', 'gemini-4-argon', 'gemini-4-neon', 'gpt-6-luna', 'gpt-6-sol']],
  ])('tells %s apart', (_name, models) => {
    const colors = [...colorsOf(Object.fromEntries(models.map((m) => [m, 1])), {})]
    for (const [i, [a, colorA]] of colors.entries()) {
      // The default swatches themselves are 16 apart at the closest, opus beside gray.
      for (const [b, colorB] of colors.slice(0, i)) expect(apart(colorA, colorB), `${a} beside ${b}`).toBeGreaterThan(16)
    }
  })

  it('gives the colors to the largest shares when there are too many models', () => {
    // Twelve one-run models sort before the two that hold nearly all the runs. Period B is small,
    // so the model that fills it has fewer runs than it would need to win on count.
    const few = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`gpt-5.${String(i + 10)}`, 5]))
    const colors = colorsOf({ ...few, 'gpt-6.1-luna': 400 }, { 'gpt-6.2-luna': 3 })
    const [a, b] = [colors.get('gpt-6.1-luna') ?? '', colors.get('gpt-6.2-luna') ?? '']
    expect(apart(a, b)).toBeGreaterThan(20)
    expect([...colors].filter(([, color]) => color === a || color === b).map(([family]) => family)).toEqual(['gpt-6.1-luna', 'gpt-6.2-luna'])
    // One amber holder, eight extra colors, and five small models left on amber.
    expect(new Set(colors.values()).size).toBe(1 + EXTRA_MODEL_COLORS.length)
  })

  type Counts = Readonly<Record<string, number>>
  const versions = (prefix: string, from: number, n: number, runs = 1): Counts =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${String(from + i)}`, runs]))
  /** How far apart two periods are, 0 to 1, by the part of each that `keyOf` gives each key. */
  const moveBetween = (a: Counts, b: Counts, keyOf: (family: string) => string): number => {
    const parts = new Map<string, number>()
    for (const [counts, sign] of [[a, -1], [b, 1]] as const) {
      const total = Object.values(counts).reduce((sum, n) => sum + n, 0)
      for (const [family, n] of Object.entries(counts)) parts.set(keyOf(family), (parts.get(keyOf(family)) ?? 0) + sign * n / total)
    }
    return [...parts.values()].reduce((sum, part) => sum + Math.abs(part), 0) / 2
  }

  it.each<[string, Counts, Counts]>([
    ['one amber model to twenty others', { 'gpt-5.1': 20 }, versions('gpt-5.', 10, 20)],
    ['twenty amber models to twenty others', versions('gpt-5.', 10, 20), versions('gpt-5.', 30, 20)],
    ['one gray model to twenty others', { 'gemini-1': 20 }, versions('gemini-', 10, 20)],
    ['a swatch model that kept its share, with the rest replaced', { 'gpt-5.0': 5, ...versions('gpt-5.', 10, 15) }, { 'gpt-5.0': 5, ...versions('gpt-5.', 30, 15) }],
    ['amber that spread out while gray closed in', { 'gpt-5.1': 20, ...versions('gemini-', 10, 20) }, { ...versions('gpt-5.', 10, 20), 'gemini-1': 20 }],
  ])('shows all of a switch from %s', (_name, a, b) => {
    for (const [before, after] of [[a, b], [b, a]] as const) {
      const colors = colorsOf(before, after)
      expect(moveBetween(before, after, (family) => colors.get(family) ?? '')).toBeCloseTo(moveBetween(before, after, (family) => family), 9)
    }
    expect(colorsOf(b, a), 'swapping the periods keeps every color').toEqual(new Map([...colorsOf(a, b)]))
  })

  it('shows all of any switch, however many models share the colors', () => {
    let seed = 64
    const next = (n: number): number => {
      seed = seed * 48271 % 2147483647
      return seed % n
    }
    const names = Object.keys({ ...versions('gpt-5.', 10, 15), ...versions('gemini-', 10, 15), ...versions('claude-opus-', 10, 5), ...versions('gpt-7.', 10, 5) })
    const pick = (): Counts => Object.fromEntries(names.filter(() => next(2) === 0).map((name) => [name, 1 + next(next(4) === 0 ? 200 : 5)]))
    for (let i = 0; i < 300; i += 1) {
      const [a, b] = [pick(), pick()]
      const colors = colorsOf(a, b)
      expect(moveBetween(a, b, (family) => colors.get(family) ?? ''), JSON.stringify([a, b])).toBeCloseTo(moveBetween(a, b, (family) => family), 9)
    }
  })
})

describe('the mix bars', () => {
  const bars = (title: string): (string | null)[][] =>
    within(screen.getByRole('region', { name: title })).getAllByRole('list')
      .map((bar) => within(bar).getAllByRole('listitem').map((segment) => segment.textContent))

  it('puts the periods one above the other with the models in one order, so a move shows', async () => {
    mount(moved())
    await screen.findByRole('region', { name: 'MODEL MIX' })
    expect(bars('MODEL MIX')).toEqual([
      ['75%', '25%'],
      ['25%', '75%'],
    ])
    const names = screen.getAllByRole('listitem', { name: /^(claude|gpt)-/ }).map((segment) => segment.getAttribute('aria-label'))
    expect(names).toEqual(['claude-opus-5: 75%', 'gpt-6-luna: 25%', 'claude-opus-5: 25%', 'gpt-6-luna: 75%'])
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

describe('the period galaxies', () => {
  const card = (title: string): Promise<HTMLElement> => screen.findByRole('region', { name: title })
  const stateOf = (el: HTMLElement): GalaxyFieldState => JSON.parse(within(el).getByTestId('galaxy-field').dataset['state'] ?? '{}') as GalaxyFieldState
  const canvasOf = (el: HTMLElement): HTMLElement => within(el).getByTestId('galaxy-canvas')
  const drawnDots = async (el: HTMLElement, dots: number): Promise<GalaxyFieldState> => {
    await waitFor(() => { expect(stateOf(el)).toMatchObject({ dots, expected: dots }) })
    return stateOf(el)
  }
  /** jsdom's events carry no offset, which the scene reads. */
  const at = async (el: HTMLElement, type: string, more: Record<string, unknown> = {}): Promise<boolean> => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: W / 2, clientY: H / 2 })
    for (const [k, v] of Object.entries({ offsetX: W / 2, offsetY: H / 2, ...more })) Object.defineProperty(event, k, { value: v })
    await act(async () => {
      el.dispatchEvent(event)
      await Promise.resolve()
    })
    return event.defaultPrevented
  }

  it.each([SCOPED, '#/compare'])('shows a complete switch between models sharing amber on %s', async (hash) => {
    const models = ['gpt-5.1', 'gpt-5.2']
    mount(models.map((primaryModel, i) => entry(day(9 + 7 * i), { primaryModel })), hash)
    const cards = await Promise.all([card('Nov 8 – 14 · 1 run'), card('Nov 15 – 21 · 1 run')])
    await Promise.all(cards.map((el) => drawnDots(el, 1)))
    const key = within(screen.getByRole('list', { name: 'Models' }))
    const mix = within(screen.getByRole('region', { name: 'MODEL MIX' }))
    const keyColors = models.map((model) => key.getByText(model).closest('li')
      ?.querySelector<HTMLElement>('span')?.style.backgroundColor)
    const barColors = models.map((model) => mix.getByRole('listitem', { name: `${model}: 100%` }).style.backgroundColor)
    const canvasColors = cards.map((el) => {
      const canvas = canvasOf(el) as HTMLCanvasElement
      const colors = [...(fills.get(canvas) ?? [])]
      return colors.map((color) => {
        const sample = document.createElement('span')
        sample.style.backgroundColor = color === AMBER ? 'var(--rx-model-luna)' : color
        return sample.style.backgroundColor
      })
    })
    expect(new Set(barColors).size, 'the two 100% bars need different colors').toBe(2)
    expect(keyColors).toEqual(barColors)
    for (const [i, colors] of canvasColors.entries()) expect(colors).toContain(barColors[i])
  })

  it.each([SCOPED, '#/compare'])('shows a near-complete switch between two sol models beside two opus models on %s', async (hash) => {
    for (const [token, hex] of SWATCHES) document.documentElement.style.setProperty(token, hex)
    const SOLS = ['gpt-6.1-sol', 'gpt-6.2-sol'] as const
    mount(SOLS.flatMap((sol, week) => ['claude-opus-4-8', 'claude-opus-5', ...Array.from({ length: 38 }, () => sol)]
      .map((primaryModel, i) => entry(day(8 + 7 * week + i % 7, 1 + i % 20), { primaryModel }))), hash)
    const cards = await Promise.all([card('Nov 8 – 14 · 40 runs'), card('Nov 15 – 21 · 40 runs')])
    await Promise.all(cards.map((el) => drawnDots(el, 40)))
    const key = within(screen.getByRole('list', { name: 'Models' }))
    const mix = within(screen.getByRole('region', { name: 'MODEL MIX' }))
    const plain = (color: string): string => {
      const token = /^var\((--.+)\)$/.exec(color)?.[1]
      return token === undefined ? color : document.documentElement.style.getPropertyValue(token)
    }
    const barColors = SOLS.map((sol) => plain(mix.getByRole('listitem', { name: `${sol}: 95%` }).style.backgroundColor))
    const keyColors = SOLS.map((sol) => plain(key.getByText(sol).closest('li')?.querySelector<HTMLElement>('span')?.style.backgroundColor ?? ''))
    expect(apart(barColors[0] ?? '', barColors[1] ?? ''), barColors.join(' beside ')).toBeGreaterThan(20)
    expect(keyColors).toEqual(barColors)
    for (const [i, el] of cards.entries()) {
      const painted = [...(fills.get(canvasOf(el) as HTMLCanvasElement) ?? [])].filter((color) => color.startsWith('#'))
      const gaps = barColors.map((bar) => Math.min(...painted.map((color) => apart(color, bar))))
      expect(gaps[i], `card ${String(i)} paints its own sol model`).toBeLessThan(0.5)
      expect(gaps[1 - i], `card ${String(i)} paints nothing like the other`).toBeGreaterThan(20)
    }
  })

  it.each([SCOPED, '#/compare'])('leaves none of the first color when one amber model gives way to twenty on %s', async (hash) => {
    const others = Array.from({ length: 20 }, (_, i) => `gpt-5.${String(i + 10)}`)
    mount([...others.map(() => 'gpt-5.1'), ...others].map((primaryModel, i) => entry(day(i < 20 ? 9 : 16, 1 + i % 20), { primaryModel })), hash)
    const cards = await Promise.all([card('Nov 8 – 14 · 20 runs'), card('Nov 15 – 21 · 20 runs')])
    await Promise.all(cards.map((el) => drawnDots(el, 20)))
    const mix = within(screen.getByRole('region', { name: 'MODEL MIX' }))
    const key = within(screen.getByRole('list', { name: 'Models' }))
    const first = mix.getByRole('listitem', { name: 'gpt-5.1: 100%' }).style.backgroundColor
    for (const model of others) {
      const bar = mix.getByRole('listitem', { name: `${model}: 5%` }).style.backgroundColor
      expect(bar, model).not.toBe(first)
      expect(key.getByText(model).closest('li')?.querySelector<HTMLElement>('span')?.style.backgroundColor).toBe(bar)
    }
    const painted = cards.map((el) => fills.get(canvasOf(el) as HTMLCanvasElement) ?? new Set<string>())
    expect(painted.map((colors) => colors.has(AMBER))).toEqual([true, false])
  })

  it('draws each period on one scale, with one key for the models of both', async () => {
    mount([...moved(), entry(day(12, 9), LUNA), entry(day(12, 10), LUNA)])
    const a = await drawnDots(await card('Nov 8 – 14 · 6 runs'), 6)
    const b = await drawnDots(await card('Nov 15 – 21 · 4 runs'), 4)
    expect(a.camera).toEqual(b.camera)
    expect(a.camera.s).toBeGreaterThan(0)
    const keys = screen.getAllByRole('list', { name: 'Models' })
    expect(keys.map((key) => within(key).getAllByRole('listitem').map((li) => li.textContent))).toEqual([['gpt-6-luna', 'claude-opus-5']])
  })

  it('places every project the same way in both cards, though each had runs in one period', async () => {
    mount([entry(day(9)), billing(day(16)), billing(day(17))], '#/compare')
    const a = await drawnDots(await card('Nov 8 – 14 · 1 run'), 1)
    const b = await drawnDots(await card('Nov 15 – 21 · 2 runs'), 2)
    expect([a.galaxies, b.galaxies]).toEqual([2, 2])
    expect(a.camera).toEqual(b.camera)
  })

  it('stays put under the wheel, a drag and the camera keys, and lets the page scroll', async () => {
    mount(moved())
    const el = await card('Nov 8 – 14 · 4 runs')
    const before = await drawnDots(el, 4)
    expect(await at(canvasOf(el), 'wheel', { deltaY: -400 })).toBe(false)
    await at(canvasOf(el), 'pointerdown', { pointerId: 1 })
    await at(canvasOf(el), 'pointermove', { clientX: 20, clientY: 20 })
    await at(canvasOf(el), 'pointerup', { pointerId: 1 })
    await at(canvasOf(el), 'dblclick')
    expect(fireEvent.keyDown(window, { key: 'f' })).toBe(true)
    expect(stateOf(el)).toMatchObject({ camera: before.camera, zoom: 1, hud: null })
    expect(location.hash).toBe(SCOPED)
  })

  it('names the run under the pointer, without a zero for tokens the log does not hold', async () => {
    mount([unmeasured(day(9), { title: 'Sort the fixture list' })])
    const el = await card('Nov 8 – 14 · 1 run')
    await drawnDots(el, 1)
    // The one run is at the core.
    await at(canvasOf(el), 'pointermove')
    const tip = await screen.findByTestId('tooltip')
    expect(tip.textContent).toContain('Sort the fixture list')
    expect(tip.textContent).toContain('Est. — (unmeasured) tokens unmeasured')
    await at(canvasOf(el), 'pointerleave')
    await waitFor(() => { expect(screen.queryByTestId('tooltip')).toBeNull() })
  })

  it('follows the picked periods, and says when one is empty', async () => {
    mount(moved())
    await card('Nov 8 – 14 · 4 runs')
    location.hash = compareHash([1, 8], [8, 15])
    const a = await card('Nov 1 – 7 · 0 runs')
    await drawnDots(a, 0)
    expect(within(a).getByText('No runs in this period')).toBeTruthy()
    await drawnDots(await card('Nov 8 – 14 · 4 runs'), 4)
  })
})
