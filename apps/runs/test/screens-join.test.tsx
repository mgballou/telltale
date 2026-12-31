// @vitest-environment jsdom
// The Index's hidden sources and search filters on Project and Compare: the real route, reader
// client and `ReaderService` over the package's fictional logs, which hold one project with runs
// from two sources, `claude` and `codex`. What the galaxy drew is read from its `data-state`.

import { resolve } from 'node:path'

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import type { UserEvent } from '@testing-library/user-event'
import { absPath } from 'agent-logs'
import { nodeFileAccess } from 'agent-logs/node'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { App } from '../src/App'
import type { GalaxyFieldState } from '../src/galaxy/galaxy-scene'
import type { EventMessage, IndexFilter, IndexView, ReplyMessage } from '../src/reader/api'
import { readerClient } from '../src/reader/client'
import { ReaderService } from '../src/reader/service'

const REPO = '/home/dev/projects/example-app'
const homeZone = process.env['TZ']
const NOW = Date.parse('2026-11-26T12:00:00Z')
/** Two five-day periods with every fixture run in the second. */
const WEEKS = `?a=${String(Date.parse('2026-11-11T00:00:00Z'))},${String(Date.parse('2026-11-16T00:00:00Z'))}&b=${String(Date.parse('2026-11-16T00:00:00Z'))},${String(Date.parse('2026-11-27T00:00:00Z'))}`

beforeEach(() => {
  process.env['TZ'] = 'UTC'
  window.history.replaceState(null, '', '#/')
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  const noDraw = (): undefined => undefined
  const context = new Proxy<Record<string, unknown>>({ measureText: (text: string) => ({ width: text.length * 7 }) }, {
    get: (target, name) => target[String(name)] ?? noDraw,
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D)
  for (const size of ['clientWidth', 'offsetWidth', 'clientHeight', 'offsetHeight'] as const) vi.spyOn(HTMLElement.prototype, size, 'get').mockReturnValue(640)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 640))
  vi.stubGlobal('ResizeObserver', class {
    observe = vi.fn()
    unobserve = vi.fn()
    disconnect = vi.fn()
  })
  Object.assign(Element.prototype, { scrollIntoView: noDraw, scrollTo: noDraw })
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

interface Asked {
  readonly call: string
  readonly hiddenSourceLabels?: readonly string[]
  readonly filters?: readonly IndexFilter[]
  readonly scope?: string
  readonly brush?: IndexView['brushRange']
}

/** The app on the Index, range All, with every fixture log scanned. */
async function launch() {
  const root = resolve('../../packages/agent-logs/fixtures/runs')
  const store = { read: () => Promise.resolve(new Uint8Array()), write: () => Promise.resolve() }
  let receive: (message: EventMessage | ReplyMessage) => void = () => undefined
  const asked: Asked[] = []
  let index: IndexView | undefined
  // A test sets one of these to hold back, or refuse, each `getIndexView` reply that follows.
  const reads = { held: false, refused: false }
  const service = new ReaderService({
    files: () => nodeFileAccess(),
    // The fixtures' repository is not on this disk, so answer as git would there.
    host: {
      gitCommonDir: (cwd) => Promise.resolve(cwd.startsWith(REPO) ? absPath(`${REPO}/.git`) : null),
      agySummaries: () => Promise.resolve([]),
    },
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
      // With no machine name, each source is named for its folder.
      defaults: () => Promise.resolve({
        machineName: null,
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
      if (!('call' in message)) return
      asked.push({ ...(message.params as object), call: message.call })
      if (message.call === 'getIndexView' && reads.held) return
      if (message.call === 'getIndexView' && reads.refused) {
        receive({ id: message.id, ok: false, error: { kind: 'internal', why: 'refused by the test' } })
        return
      }
      void service.handle(message.id, message.call, message.params).then((reply) => {
        if (message.call === 'getIndexView' && 'ok' in reply && reply.ok) index = reply.result as IndexView
        receive(reply)
      })
    },
  })
  await waitFor(() => { expect(service.runCount).toBeGreaterThan(0) })
  await service.idle()
  render(<App reader={{ client, onNote: () => () => undefined }} />)
  const user = userEvent.setup()
  await user.click(await screen.findByRole('tab', { name: 'All' }))
  await waitFor(() => { expect(index?.range).toBe('all') })
  const galaxy = index?.projectGalaxies[0]
  if (galaxy === undefined) throw new Error('No project')
  const bySource = (label: string): number => galaxy.runs.filter((r) => r.row.sourceLabel === label).length
  return {
    user,
    projectId: galaxy.project.id,
    runs: { claude: bySource('claude'), codex: bySource('codex'), all: galaxy.runs.length },
    reads,
    /** What the reader sends when its index changed. */
    changeIndex: () => { act(() => { receive({ event: { kind: 'index-changed', indexVersion: 99, projectIds: [], runIds: [] } }) }) },
    count: (call: string): number => asked.filter((a) => a.call === call).length,
    last: (call: string): Asked | undefined => asked.findLast((a) => a.call === call),
  }
}

const go = (hash: string): void => { act(() => { window.location.hash = hash }) }
const line = (): HTMLElement | null => screen.queryByTestId('filter-bar')
const bar = (): HTMLElement => screen.getByTestId('filter-bar')
const field = (): GalaxyFieldState => JSON.parse(screen.getByTestId('galaxy-field').dataset['state'] ?? '{}') as GalaxyFieldState
const toggle = async (user: UserEvent, label: string): Promise<void> => { await user.click(await screen.findByRole('checkbox', { name: new RegExp(label) })) }
const statRuns = (n: number): Promise<HTMLElement> => screen.findByLabelText(`RUNS: ${String(n)}`)
/** The compare table's `runs` row: Period A, then Period B. */
const compareRuns = (): (string | null)[] => within(screen.getByRole('rowheader', { name: 'runs' }).closest('tr') as HTMLElement).getAllByRole('cell').slice(0, 2).map((c) => c.textContent)
const rowCount = (): number => document.querySelectorAll('tr[data-row-id]').length

async function pickTool(user: UserEvent, name: string): Promise<void> {
  await user.keyboard('{Control>}k{/Control}')
  await user.keyboard(name)
  await user.click(await screen.findByRole('option', { name: new RegExp(`^${name}`) }))
}

it('leaves a source hidden on the Index out of Project, its trends and Compare, and says so on each', async () => {
  const { user, projectId, runs, last } = await launch()
  expect(runs.claude).toBeGreaterThan(0)
  expect(runs.codex).toBeGreaterThan(0)
  await toggle(user, 'codex')
  go(`#/project/${encodeURIComponent(projectId)}`)

  await statRuns(runs.claude)
  expect(last('getProjectView')).toMatchObject({ hiddenSourceLabels: ['codex'], filters: [] })
  expect(line()?.textContent).toContain('1 of 2 sources · claude')
  expect(rowCount()).toBe(runs.claude)
  // The hidden runs stay in the galaxy, faded.
  await waitFor(() => { expect([field().expected, field().visibleExpected]).toEqual([runs.all, runs.claude]) })

  await user.click(screen.getByRole('tab', { name: 'Trends' }))
  await waitFor(() => {
    const charts = JSON.parse(within(screen.getByTestId('trend-runs')).getByTestId('dot-chart').dataset['state'] ?? '{}') as { columns?: { value: number }[] }
    expect(charts.columns?.reduce((n, c) => n + c.value, 0)).toBe(runs.claude)
  })
  expect(last('getProjectTrends')?.hiddenSourceLabels).toEqual(['codex'])

  await user.click(screen.getByRole('button', { name: 'Compare periods' }))
  expect(window.location.hash).toBe(`#/compare/${encodeURIComponent(projectId)}`)
  go(`${window.location.hash}${WEEKS}`)
  await waitFor(() => { expect(compareRuns()).toEqual(['0', String(runs.claude)]) })
  expect(last('getCompareView')).toMatchObject({ scope: projectId, hiddenSourceLabels: ['codex'], filters: [] })
  expect(line()?.textContent).toContain('1 of 2 sources · claude')

  await user.click(screen.getByRole('button', { name: 'Compare all projects' }))
  await screen.findByRole('heading', { name: /^All projects · / })
  expect(window.location.hash).toBe(`#/compare${WEEKS}`)
  await waitFor(() => { expect(compareRuns()).toEqual(['0', String(runs.claude)]) })
  expect(last('getCompareView')).toMatchObject({ scope: 'all', hiddenSourceLabels: ['codex'] })
  expect(line()?.textContent).toContain('1 of 2 sources · claude')
  expect(screen.queryByRole('button', { name: 'Compare all projects' })).toBeNull()

  await user.click(screen.getByRole('button', { name: 'Reset' }))
  await waitFor(() => { expect(compareRuns()).toEqual(['0', String(runs.all)]) })
  expect(line()).toBeNull()
})

it('keeps the box unchecked back on the Index, and checking it again clears Project', async () => {
  const { user, projectId, runs } = await launch()
  await toggle(user, 'claude')
  go(`#/project/${encodeURIComponent(projectId)}`)
  await statRuns(runs.codex)
  await user.keyboard('{Escape}')
  await waitFor(() => { expect(screen.getByRole('checkbox', { name: /claude/ }).getAttribute('aria-checked')).toBe('false') })
  await toggle(user, 'claude')
  go(`#/project/${encodeURIComponent(projectId)}`)
  await statRuns(runs.all)
  expect(line()).toBeNull()
})

it('carries a search filter to both screens, where it can be removed or reset', async () => {
  const { user, projectId, runs, last } = await launch()
  await pickTool(user, 'Bash')
  const filters = [{ kind: 'tool', value: 'Bash' }]
  await waitFor(() => { expect(last('getIndexView')?.filters).toEqual(filters) })
  go(`#/project/${encodeURIComponent(projectId)}`)
  await waitFor(() => { expect(last('getProjectView')?.filters).toEqual(filters) })
  // An empty field also shows fewer runs, so wait for the galaxy itself.
  await waitFor(() => { expect(field().expected).toBe(runs.all) })
  const visible = field().visibleExpected
  expect(visible).toBeLessThan(runs.all)
  await statRuns(visible)
  expect(line()?.textContent).toContain('2 of 2 sources')
  within(bar()).getByText('tool: Bash')

  go(`#/compare/${encodeURIComponent(projectId)}${WEEKS}`)
  await waitFor(() => { expect(compareRuns()).toEqual(['0', String(visible)]) })
  expect(last('getCompareView')?.filters).toEqual(filters)
  await user.click(within(bar()).getByRole('button', { name: 'Remove tool: Bash' }))
  await waitFor(() => { expect(compareRuns()).toEqual(['0', String(runs.all)]) })
  expect(line()).toBeNull()
})

it('shows each screen at zero, with no error, while every source is hidden', async () => {
  const { user, projectId, runs } = await launch()
  await toggle(user, 'claude')
  await toggle(user, 'codex')
  go(`#/project/${encodeURIComponent(projectId)}`)
  await statRuns(0)
  expect(line()?.textContent).toContain('0 of 2 sources · all hidden')
  // The galaxy, the model bar and the table.
  expect(screen.getAllByText('No runs match active filters')).toHaveLength(3)
  await waitFor(() => { expect(field().expected).toBe(runs.all) })
  await user.click(screen.getByRole('tab', { name: 'Trends' }))
  expect(await screen.findAllByText('No runs in period')).toHaveLength(3)
  expect(screen.queryByRole('alert')).toBeNull()

  for (const scope of [`/${encodeURIComponent(projectId)}`, '']) {
    go(`#/compare${scope}${WEEKS}`)
    await screen.findByRole('heading', { name: scope === '' ? /^All projects · / : /^example-app · / })
    await waitFor(() => { expect(compareRuns()).toEqual(['0', '0']) })
    expect(line()?.textContent).toContain('0 of 2 sources · all hidden')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByTestId('screen-compare').textContent).not.toMatch(/NaN|Infinity|undefined/)
  }
  await user.click(screen.getByRole('button', { name: 'Reset' }))
  await waitFor(() => { expect(compareRuns()).toEqual(['0', String(runs.all)]) })
})

it('never marks an old reply as one for the filters now in force', async () => {
  const { user, projectId, runs } = await launch()
  await toggle(user, 'claude')
  await toggle(user, 'codex')
  go(`#/compare/${encodeURIComponent(projectId)}${WEEKS}`)
  await waitFor(() => { expect(compareRuns()).toEqual(['0', '0']) })
  const marked = vi.spyOn(performance, 'mark')
  await user.click(screen.getByRole('button', { name: 'Reset' }))
  await waitFor(() => { expect(compareRuns()).toEqual(['0', String(runs.all)]) })
  // The mark follows the paint, so on a busy machine the old reply's can still be due when the
  // spy starts, and the new one's after the table shows it. Only marks made with no source
  // hidden are the filters now in force: wait for them, and each must carry the new reply.
  const marksInForce = (): number[] => marked.mock.calls
    .filter(([name]) => name === 'runs:compare-page')
    .map(([, options]) => options?.detail as { runsB: number; hiddenSources: number })
    .filter((mark) => mark.hiddenSources === 0)
    .map((mark) => mark.runsB)
  await waitFor(() => { expect(marksInForce()).toEqual([runs.all]) })
})

/* ------------------------------------------- the empty palette's recent runs -- */

/** The runs the empty palette lists. */
const recentIds = (): (string | undefined)[] => screen.queryAllByTestId('search-palette-item').map((o) => o.dataset['runId'])
const openPalette = async (user: UserEvent): Promise<void> => {
  await user.keyboard('{Control>}k{/Control}')
  await screen.findByTestId('search-palette')
}
const recentCount = async (user: UserEvent, n: number): Promise<void> => {
  await openPalette(user)
  await waitFor(() => { expect(recentIds()).toHaveLength(n) })
  await user.click(screen.getByRole('button', { name: 'Close search' }))
}
const SCREENS = [
  ['Project', (id: string) => `#/project/${encodeURIComponent(id)}`],
  ['Compare', (id: string) => `#/compare/${encodeURIComponent(id)}${WEEKS}`],
] as const

it.each(SCREENS)('lists every recent run again after a Reset on %s', async (name, hashOf) => {
  const { user, projectId, runs } = await launch()
  await recentCount(user, runs.all)
  await toggle(user, 'claude')
  await toggle(user, 'codex')
  await screen.findByText(/all hidden/)
  go(hashOf(projectId))
  await screen.findByTestId(`screen-${name.toLowerCase()}`)
  await screen.findByTestId('filter-bar')
  await recentCount(user, 0)
  await user.click(within(bar()).getByRole('button', { name: 'Reset' }))
  await recentCount(user, runs.all)
})

it.each(SCREENS)('lists every recent run again after a chip is removed on %s', async (name, hashOf) => {
  const { user, projectId, runs } = await launch()
  await pickTool(user, 'Bash')
  await waitFor(() => { expect(screen.queryByTestId('search-palette')).toBeNull() })
  go(hashOf(projectId))
  await screen.findByTestId(`screen-${name.toLowerCase()}`)
  const chip = await screen.findByRole('button', { name: 'Remove tool: Bash' })
  await openPalette(user)
  await waitFor(() => { expect(recentIds().length).toBeGreaterThan(0) })
  expect(recentIds().length).toBeLessThan(runs.all)
  await user.click(screen.getByRole('button', { name: 'Close search' }))
  await user.click(chip)
  await recentCount(user, runs.all)
})

it('leaves a source out of the recent runs even when the Index never got its reply', async () => {
  const { user, projectId, runs, reads } = await launch()
  reads.held = true
  await toggle(user, 'codex')
  // On the Index itself, the list waits for a reply to the filters in force.
  await openPalette(user)
  expect(recentIds()).toEqual([])
  await user.click(screen.getByRole('button', { name: 'Close search' }))
  go(`#/project/${encodeURIComponent(projectId)}`)
  await statRuns(runs.claude)
  reads.held = false
  await recentCount(user, runs.claude)
})

it('follows a range picked on Project', async () => {
  const { user, projectId, runs, last } = await launch()
  go(`#/project/${encodeURIComponent(projectId)}`)
  await statRuns(runs.all)
  await user.click(screen.getByRole('tab', { name: '24h' }))
  await waitFor(() => { expect(last('getProjectView')).toMatchObject({ range: '24h' }) })
  await openPalette(user)
  await waitFor(() => { expect(last('getIndexView')).toMatchObject({ range: '24h', brush: null }) })
  await waitFor(() => { expect(screen.getByTestId('search-palette').dataset['loading']).toBe('false') })
  expect(recentIds().length).toBeLessThan(runs.all)
})

it.each([...SCREENS, ['Sources', () => '#/sources']] as const)('lists runs from outside the days picked on the Index once on %s', async (name, hashOf) => {
  const { user, projectId, runs, last } = await launch()
  // Every fixture run is on the strip's first day. Moving the start handle a day on leaves it out.
  screen.getByRole('slider', { name: 'Start date' }).focus()
  await user.keyboard('{ArrowRight}')
  await waitFor(() => { expect(last('getIndexView')?.brush).toMatchObject({ start: Date.parse('2026-11-21T00:00:00Z') }) })
  await recentCount(user, 0)
  go(hashOf(projectId))
  await screen.findByTestId(`screen-${name.toLowerCase()}`)
  await recentCount(user, runs.all)
  expect(last('getIndexView')).toMatchObject({ range: 'all', brush: null })
  // The Index starts again with no days picked.
  go('#/')
  await screen.findByTestId('screen-index')
  await recentCount(user, runs.all)
})

it('asks the reader for the recent runs only off the Index', async () => {
  const { user, projectId, runs, count } = await launch()
  const before = count('getIndexView')
  await recentCount(user, runs.all)
  expect(count('getIndexView')).toBe(before)
  go(`#/project/${encodeURIComponent(projectId)}`)
  await statRuns(runs.all)
  await openPalette(user)
  await waitFor(() => { expect(recentIds()).toHaveLength(runs.all) })
  expect(count('getIndexView')).toBe(before + 1)
})

it('says so when the recent runs cannot be read, and tries again when the index changes', async () => {
  const { user, projectId, runs, reads, changeIndex } = await launch()
  go(`#/project/${encodeURIComponent(projectId)}`)
  await statRuns(runs.all)
  reads.refused = true
  await openPalette(user)
  expect((await screen.findByTestId('search-palette-error')).textContent).toBe('Your recent runs did not load. Type to search, or close this and open it again. (Error: internal)')
  expect(recentIds()).toEqual([])
  reads.refused = false
  changeIndex()
  await waitFor(() => { expect(recentIds()).toHaveLength(runs.all) })
  expect(screen.queryByTestId('search-palette-error')).toBeNull()
})
