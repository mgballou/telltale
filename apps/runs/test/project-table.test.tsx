// @vitest-environment jsdom
// The Project screen's runs table on the real route, over the real reader client. Most tests answer
// with the reader's own `projectViewOf` over fictional runs; the last one runs the whole
// `ReaderService` over the package's fixture logs. jsdom has no layout, so the table's viewport gets
// a height by hand and each canvas a size; what the galaxy drew is read from its `data-state`.

import { resolve } from 'node:path'

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { dollars, duration, instant, PRICES_VERSION } from 'agent-logs'
import type { ScanIndexEntry } from 'agent-logs'
import { nodeFileAccess } from 'agent-logs/node'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { App } from '../src/App'
import type { GalaxyFieldState } from '../src/galaxy/galaxy-scene'
import type { EventMessage, ReplyMessage } from '../src/reader/api'
import { readerClient } from '../src/reader/client'
import { checkProjectViewRequest, projectViewOf } from '../src/reader/project-view'
import { ReaderService } from '../src/reader/service'
import { DAY, entry, NO_RATE, priced, PROJECTS, unmeasured, WEB } from './project-fixtures'

// The table builds its date formats when it loads, so the zone is set before the imports run.
vi.hoisted(() => {
  process.env['TZ'] = 'UTC'
})

const VIEW = 480
const ROW = 45
const homeZone = process.env['TZ']
const NOW = Date.parse('2026-11-21T18:00:00Z')

const isViewport = (el: Element): boolean => el.getAttribute('data-slot') === 'table-viewport'

beforeEach(() => {
  process.env['TZ'] = 'UTC'
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  const noDraw = (): undefined => undefined
  const context = new Proxy<Record<string, unknown>>({ measureText: (text: string) => ({ width: text.length * 7 }) }, {
    get: (target, name) => target[String(name)] ?? noDraw,
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(640)
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(640)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(VIEW)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(VIEW)
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
    if (!isViewport(this)) return VIEW
    // As a browser would: the header, the rows in the page and the spacers around them.
    const spacers = [...this.querySelectorAll<HTMLElement>('[data-slot="table-spacer"]')].reduce((n, el) => n + Number.parseFloat(el.style.height), 0)
    return Math.max(VIEW, 28 + spacers + this.querySelectorAll('tr[data-row-id]').length * ROW)
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, VIEW))
  vi.stubGlobal('ResizeObserver', class {
    observe = vi.fn()
    unobserve = vi.fn()
    disconnect = vi.fn()
  })
  Object.assign(Element.prototype, {
    scrollIntoView: noDraw,
    // Clamped to the content, as a browser clamps it: a table that scrolls before its rows are in stays at the top.
    scrollTo(this: Element, options?: ScrollToOptions) {
      this.scrollTop = Math.min(options?.top ?? 0, this.scrollHeight - this.clientHeight)
      this.dispatchEvent(new Event('scroll'))
    },
  })
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const name of ['scrollIntoView', 'scrollTo']) Reflect.deleteProperty(Element.prototype, name)
  if (homeZone === undefined) delete process.env['TZ']
  else process.env['TZ'] = homeZone
})

async function openProject(entries: readonly ScanIndexEntry[]): Promise<void> {
  window.history.replaceState(null, '', `#/project/${encodeURIComponent(WEB)}`)
  let receive: (message: EventMessage | ReplyMessage) => void
  const client = readerClient({
    onMessage(handler) {
      receive = handler
      return () => undefined
    },
    send(message) {
      if (!('call' in message) || message.call !== 'getProjectView') return
      const request = checkProjectViewRequest(message.params)
      if (!request.ok) throw new Error(request.error.kind)
      const reply = projectViewOf(request.value, { entries, projects: PROJECTS })
      const meta = { indexVersion: 1, scanning: false, elapsed: duration(1) }
      receive(reply.ok ? { id: message.id, ok: true, result: reply.value, meta } : { id: message.id, ...reply })
    },
  })
  render(<App reader={{ client, onNote: () => () => undefined }} />)
  await rowsShown()
}

const table = (): HTMLElement => within(screen.getByRole('region', { name: 'Runs' })).getByRole('grid')
const rowEls = (): HTMLElement[] => [...table().querySelectorAll<HTMLElement>('tr[data-row-id]')]
const ids = (): string[] => rowEls().map((el) => el.dataset['rowId'] ?? '')
const rowsShown = (): Promise<void> => waitFor(() => { expect(rowEls().length).toBeGreaterThan(0) })
const header = (name: string): HTMLElement => within(table()).getByRole('columnheader', { name: new RegExp(`^${name.replace('$', '\\$')}`) })
const sortBy = (name: string): void => { fireEvent.click(within(header(name)).getByRole('button')) }
const viewport = (): Element => {
  const el = table().closest('[data-slot="table-viewport"]')
  if (el === null) throw new Error('No viewport')
  return el
}
const scrollTable = (top: number): void => {
  act(() => {
    viewport().scrollTop = top
    viewport().dispatchEvent(new Event('scroll'))
  })
}
const field = (): GalaxyFieldState => JSON.parse(screen.getByTestId('galaxy-field').dataset['state'] ?? '{}') as GalaxyFieldState
const back = async (): Promise<void> => {
  await act(async () => new Promise<void>((done) => {
    window.addEventListener('popstate', () => { done() }, { once: true })
    window.history.back()
  }))
}

/** Five runs whose order differs in every column; `none` has no tokens and no cost, `partial` some of each. */
function fiveRuns() {
  const cheap = entry(NOW - DAY, { title: 'Echo', primaryModel: 'gpt-6-luna', sourceLabel: 'raj-desktop', wallDuration: duration(60_000), tokensTotal: 9_000_000, costEstimate: priced(3.2) })
  const dear = entry(NOW - 2 * DAY, { title: 'alpha 10', primaryModel: 'claude-opus-5', sourceLabel: 'dana-mbp', wallDuration: duration(4_320_000), tokensTotal: 4_100_000, costEstimate: priced(12) })
  const none = unmeasured(NOW - 3 * DAY, { title: 'delta', primaryModel: 'claude-sonnet-5', sourceLabel: 'team-export', wallDuration: duration(240_000) })
  const partial = entry(NOW - 4 * DAY, {
    title: 'alpha 9', primaryModel: 'claude-haiku-4-5', sourceLabel: 'ci-vm-02', wallDuration: duration(120_000), tokensTotal: 840_000,
    costEstimate: {
      kind: 'unpriced', priceTableVersion: PRICES_VERSION, unpricedModels: ['made-up-model'], why: 'no published rate for made-up-model',
      partialDollars: dollars(5), pricedRunCount: 1, totalRunCount: 4,
    },
  })
  const noRate = entry(NOW - 5 * DAY, { title: 'charlie', primaryModel: 'gpt-6.1-sol', sourceLabel: 'lee-laptop', wallDuration: duration(180_000), tokensTotal: 512, costEstimate: NO_RATE })
  return { cheap, dear, none, partial, noRate }
}

describe('the runs table', () => {
  it('opens newest first and sorts by every column both ways, with unmeasured runs always last', async () => {
    const { cheap, dear, none, partial, noRate } = fiveRuns()
    await openProject([noRate, cheap, none, dear, partial])
    expect(within(table()).getAllByRole('columnheader').map((el) => el.dataset['columnId'])).toEqual(['started', 'title', 'model', 'source', 'wall', 'tokens', 'cost'])
    expect(header('STARTED').getAttribute('aria-sort')).toBe('descending')
    const name = new Map(Object.entries({ cheap, dear, none, partial, noRate }).map(([key, run]) => [String(run.runId), key]))
    const order = (): string => ids().map((id) => name.get(id)).join(' ')
    expect(order()).toBe('cheap dear none partial noRate')

    const both: Record<string, string> = {}
    for (const column of ['STARTED', 'TITLE', 'MODEL', 'SOURCE', 'WALL', 'TOKENS', 'EST.$']) {
      for (let click = 0; click < 2; click += 1) {
        sortBy(column)
        both[`${column} ${header(column).getAttribute('aria-sort') ?? ''}`] = order()
      }
    }
    expect(both).toEqual({
      'STARTED ascending': 'noRate partial none dear cheap',
      'STARTED descending': 'cheap dear none partial noRate',
      'TITLE ascending': 'partial dear noRate none cheap',
      'TITLE descending': 'cheap none noRate dear partial',
      'MODEL ascending': 'partial dear none cheap noRate',
      'MODEL descending': 'noRate cheap none dear partial',
      'SOURCE ascending': 'partial dear noRate cheap none',
      'SOURCE descending': 'none cheap noRate dear partial',
      'WALL ascending': 'cheap partial noRate none dear',
      'WALL descending': 'dear none noRate partial cheap',
      'TOKENS ascending': 'noRate partial dear cheap none',
      'TOKENS descending': 'cheap dear partial noRate none',
      'EST.$ ascending': 'cheap partial dear none noRate',
      'EST.$ descending': 'dear partial cheap none noRate',
    })
  // Fourteen sorts of a mounted app: over 5 s on a busy machine.
  }, 30_000)

  it('starts EST.$ at the dearest run though the newest has no cost', async () => {
    const { dear, none } = fiveRuns()
    await openProject([dear, { ...none, startedAt: instant(NOW - 1000) }])
    sortBy('EST.$')
    expect(header('EST.$').getAttribute('aria-sort')).toBe('descending')
    expect(ids()[0]).toBe(dear.runId)
  })

  it('writes a price, a part price with its count, and a dash with its reason, never $0', async () => {
    const { cheap, dear, none, partial, noRate } = fiveRuns()
    await openProject([noRate, cheap, none, dear, partial])
    const cells = rowEls().map((row) => [...row.querySelectorAll('td')])
    expect(cells.map((c) => c[6]?.textContent)).toEqual(['$3.20', '$12.00', '—', '$5.00+ (3 unpriced)', '—'])
    expect(cells.map((c) => c[5]?.textContent)).toEqual(['9.0M', '4.1M', '—', '840K', '512'])
    expect(cells[2]?.[5]?.querySelector('[title]')?.getAttribute('title')).toBe('no token usage in log')
    expect(cells[2]?.[6]?.querySelector('[title]')?.getAttribute('title')).toBe('no token usage to price')
    expect(cells[4]?.[6]?.querySelector('[title]')?.getAttribute('title')).toBe('no published rate for made-up-model')
    expect(cells[0]?.[0]?.textContent).toBe('Nov 20 18:00')
    expect(cells[1]?.[4]?.textContent).toBe('1h 12m')
  })

  it('rings the hovered row’s dot once, and clears it on the header, off the table and on Trends', async () => {
    const { cheap, dear } = fiveRuns()
    await openProject([cheap, dear])
    const rings = (): number => field().hoverRings + field().matchedRings + field().searchRings
    await waitFor(() => { expect([field().dots, rings()]).toEqual([2, 0]) })
    const [first, second] = rowEls()
    if (first === undefined || second === undefined) throw new Error('Two rows')
    const user = userEvent.setup()
    await user.hover(first)
    await waitFor(() => { expect(rings()).toBe(1) })
    await user.hover(second)
    await waitFor(() => { expect(rings()).toBe(1) })
    await user.hover(header('TITLE'))
    await waitFor(() => { expect(rings()).toBe(0) })
    await user.hover(first)
    await waitFor(() => { expect(rings()).toBe(1) })
    await user.hover(screen.getByTestId('project-range'))
    await waitFor(() => { expect(rings()).toBe(0) })
    await user.hover(first)
    await waitFor(() => { expect(rings()).toBe(1) })
    // By keyboard the tab changes with the pointer still over the row.
    screen.getByRole('tab', { name: 'Totals & runs' }).focus()
    await user.keyboard('{ArrowRight}')
    await screen.findByRole('region', { name: 'Trends' })
    await waitFor(() => { expect(rings()).toBe(0) })
  })

  it('opens the run on a click, and on arrows then Enter', async () => {
    const { cheap, dear, none } = fiveRuns()
    await openProject([cheap, dear, none])
    const second = rowEls()[1]
    if (second === undefined) throw new Error('No second row')
    fireEvent.click(second)
    expect(window.location.hash).toBe(`#/run/${dear.runId}`)
    await screen.findByTestId('route-record')
    await back()
    await rowsShown()
    // The opened run is still selected, so the arrows go on from it.
    expect(rowEls().map((el) => el.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false'])
    table().focus()
    const user = userEvent.setup()
    await user.keyboard('{ArrowDown}{Enter}')
    expect(window.location.hash).toBe(`#/run/${none.runId}`)
  })

  it('sorts on Enter at a header while a row is selected, by arrow or by coming back from its run', async () => {
    const { cheap, dear, none } = fiveRuns()
    await openProject([cheap, dear, none])
    const project = window.location.hash
    const selected = (): string[] => rowEls().filter((el) => el.getAttribute('aria-selected') === 'true').map((el) => el.dataset['rowId'] ?? '')
    const user = userEvent.setup()
    table().focus()
    await user.keyboard('{ArrowDown}')
    expect(selected()).toEqual([cheap.runId])
    await user.tab()
    await user.tab()
    expect(document.activeElement).toBe(within(header('TITLE')).getByRole('button'))
    await user.keyboard('{Enter}')
    expect(window.location.hash).toBe(project)
    expect(header('TITLE').getAttribute('aria-sort')).toBe('ascending')
    await user.keyboard('{ArrowDown}')
    expect(selected()).toEqual([cheap.runId])

    table().focus()
    await user.keyboard('{Enter}')
    expect(window.location.hash).toBe(`#/run/${cheap.runId}`)
    await screen.findByTestId('route-record')
    await user.keyboard('{Escape}')
    await rowsShown()
    expect(selected()).toEqual([cheap.runId])
    within(header('TOKENS')).getByRole('button').focus()
    await user.keyboard('{Enter}')
    expect(window.location.hash).toBe(project)
    expect(header('TOKENS').getAttribute('aria-sort')).toBe('descending')
  })
})

describe('1,070 runs', () => {
  const many = Array.from({ length: 1070 }, (_, i) => entry(NOW - (i + 1) * 60_000, { costEstimate: priced(1 + ((i * 7919) % 1070)) }))

  it('keeps only the rows on show in the page, each a fixed two-line height', async () => {
    await openProject(many)
    expect(table().getAttribute('aria-rowcount')).toBe('1071')
    expect(rowEls().length).toBeLessThan(40)
    expect(new Set(rowEls().map((el) => el.style.height))).toEqual(new Set(['45px']))
    scrollTable(20_000)
    expect(ids()).toContain(many[Math.floor(20_000 / ROW) + 3]?.runId)
    expect(rowEls().length).toBeLessThan(40)
  })

  it.each(['Back', 'Escape'] as const)('%s returns to the same sort and scroll; a new visit starts over', async (way) => {
    await openProject(many)
    scrollTable(9_000)
    sortBy('EST.$')
    // A new order starts at its top, where the dearest run is.
    expect(viewport().scrollTop).toBe(0)
    expect(ids()[0]).toBe(many.reduce((a, b) => (costOf(b) > costOf(a) ? b : a)).runId)
    scrollTable(20_000)
    const shown = ids()
    const opened = rowEls()[15]
    if (opened === undefined) throw new Error('No row')
    fireEvent.click(opened)
    await screen.findByTestId('route-record')
    if (way === 'Back') await back()
    else await userEvent.setup().keyboard('{Escape}')
    await rowsShown()
    expect(header('EST.$').getAttribute('aria-sort')).toBe('descending')
    expect(viewport().scrollTop).toBe(20_000)
    expect(ids()).toEqual(shown)

    await userEvent.setup().click(screen.getByRole('tab', { name: '7d' }))
    await waitFor(() => { expect(screen.getByTestId('project-range').textContent).toContain('(7d)') })
    await rowsShown()
    expect(viewport().scrollTop).toBe(0)
    expect(header('EST.$').getAttribute('aria-sort')).toBe('descending')

    act(() => { window.location.hash = '#/' })
    await screen.findByTestId('route-index')
    act(() => { window.location.hash = `#/project/${encodeURIComponent(WEB)}` })
    await screen.findByTestId('route-project')
    await rowsShown()
    expect(header('STARTED').getAttribute('aria-sort')).toBe('descending')
    expect(viewport().scrollTop).toBe(0)
  })
})

const costOf = (run: ScanIndexEntry): number => (run.costEstimate.kind === 'priced' ? run.costEstimate.dollars : -1)

it('lists the runs the whole reader finds in the fixture logs', async () => {
  const root = resolve('../../packages/agent-logs/fixtures/runs')
  const store = { read: () => Promise.resolve(new Uint8Array()), write: () => Promise.resolve() }
  let receive: (message: EventMessage | ReplyMessage) => void = () => undefined
  const service = new ReaderService({
    files: () => nodeFileAccess(),
    host: { gitCommonDir: () => Promise.resolve(null), agySummaries: () => Promise.resolve([]) },
    store,
    emit: (event) => { receive({ event }) },
    note: () => undefined,
    clock: () => performance.now(),
    now: Date.now,
    sources: {
      config: store,
      opened: () => Promise.resolve([]),
      onOpened: () => undefined,
      openFolder: () => Promise.resolve([]),
      closeFolder: () => Promise.resolve([]),
      defaults: () => Promise.resolve({
        machineName: 'Fixture',
        roots: [{ path: `${root}/claude`, runner: 'claude_code', host: null }, { path: `${root}/codex`, runner: 'codex', host: null }],
      }),
    },
  })
  const client = readerClient({
    onMessage(handler) {
      receive = handler
      return () => undefined
    },
    send(message) {
      if ('call' in message) void service.handle(message.id, message.call, message.params).then((reply) => { receive(reply) })
    },
  })
  await waitFor(() => { expect(service.runCount).toBeGreaterThan(0) })
  await service.idle()
  const index = await client.getIndexView({ range: 'all', brush: null, asOf: instant(NOW), timeZone: 'UTC', hiddenSourceLabels: [], filters: [] })
  if (!index.ok) throw new Error(index.error.kind)
  const largest = index.value.projectGalaxies[0]
  if (largest === undefined) throw new Error('No project')
  window.history.replaceState(null, '', `#/project/${encodeURIComponent(largest.project.id)}`)
  render(<App reader={{ client, onNote: () => () => undefined }} />)
  await userEvent.setup().click(await screen.findByRole('tab', { name: 'All' }))
  await waitFor(() => { expect(screen.getByTestId('project-range').textContent).toContain('(All)') })
  await rowsShown()
  expect(ids()).toEqual(largest.runs.map((r) => r.row.runId))
  const row = rowEls()[0]
  if (row === undefined) throw new Error('No row')
  fireEvent.click(row)
  await waitFor(() => { expect(screen.getByTestId('topbar-breadcrumb').textContent).toContain(largest.runs[0]?.row.title) })
})
