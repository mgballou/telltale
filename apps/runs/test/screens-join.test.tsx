// @vitest-environment jsdom
// The Index's hidden sources and search filters on Project and Compare: the real route, reader
// client and `ReaderService` over the package's fictional logs, which hold one project with runs
// from two sources, `claude` and `codex`. What the galaxy drew is read from its `data-state`.

import { resolve } from 'node:path'

import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import type { UserEvent } from '@testing-library/user-event'
import { nodeFileAccess } from 'agent-logs/node'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { App } from '../src/App'
import type { GalaxyFieldState } from '../src/galaxy/galaxy-scene'
import type { EventMessage, IndexFilter, IndexView, ReplyMessage } from '../src/reader/api'
import { readerClient } from '../src/reader/client'
import { ReaderService } from '../src/reader/service'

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
}

/** The app on the Index, range All, with every fixture log scanned. */
async function launch() {
  const root = resolve('../../packages/agent-logs/fixtures/runs')
  const store = { read: () => Promise.resolve(new Uint8Array()), write: () => Promise.resolve() }
  let receive: (message: EventMessage | ReplyMessage) => void = () => undefined
  const asked: Asked[] = []
  let index: IndexView | undefined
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
  await waitFor(() => { expect(field().visibleExpected).toBeLessThan(runs.all) })
  const visible = field().visibleExpected
  expect(field().expected).toBe(runs.all)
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
  expect(field().expected).toBe(runs.all)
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
  const replies = marked.mock.calls.filter(([name]) => name === 'runs:compare-page').map(([, options]) => options?.detail as { runsB: number })
  expect(replies.map((r) => r.runsB)).toEqual([runs.all])
})
