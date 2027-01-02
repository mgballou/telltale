// @vitest-environment jsdom
// The Project drawer's "Did it ship?" tab in the whole app, over the real reader and made-up logs.
// jsdom has no layout, so the table's viewport gets a height by hand.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { App } from '../src/App'
import { emptyText, sameGoalId, shortNext } from '../src/project/goals-tab'
import type { ReaderClient } from '../src/reader/api'
import type { DeliveryRow } from '../src/reader/delivery-types'
import { hashOf, parseHash } from '../src/routes'
import { AS_OF, app, closeApps } from './delivery-app'
import type { MadeLog } from './delivery-fixtures'
import { LISTED, PAIR_PRS, REFUSED, SHARED_CHECKOUT, UNKNOWN } from './delivery-fixtures'

const store = new Map<string, string>()
beforeEach(() => {
  store.clear()
  vi.useFakeTimers({ toFake: ['Date'], now: AS_OF + 20 * 86_400_000 })
  vi.stubGlobal('localStorage', { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value) })
  // jsdom has a `Uint8Array` of its own, and a message brings Node's: the bridge refuses the bytes.
  vi.stubGlobal('Uint8Array', structuredClone(new Uint8Array(0)).constructor)
  const noDraw = (): undefined => undefined
  const context = new Proxy<Record<string, unknown>>({ measureText: (text: string) => ({ width: text.length * 7 }) }, { get: (target, name) => target[String(name)] ?? noDraw })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 480))
  for (const name of ['clientHeight', 'offsetHeight'] as const) vi.spyOn(HTMLElement.prototype, name, 'get').mockReturnValue(480)
  for (const name of ['clientWidth', 'offsetWidth'] as const) vi.spyOn(HTMLElement.prototype, name, 'get').mockReturnValue(640)
  vi.stubGlobal('ResizeObserver', class {
    observe = vi.fn()
    unobserve = vi.fn()
    disconnect = vi.fn()
  })
  Object.assign(Element.prototype, {
    scrollIntoView: () => undefined,
    scrollTo(this: Element, options?: ScrollToOptions) {
      this.scrollTop = options?.top ?? 0
      this.dispatchEvent(new Event('scroll'))
    },
  })
})
afterEach(() => {
  cleanup()
  closeApps()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  for (const name of ['scrollIntoView', 'scrollTo']) Reflect.deleteProperty(Element.prototype, name)
})

const tab = (): HTMLElement => screen.getByRole('tab', { name: 'Did it ship?' })
const list = (): HTMLElement => screen.getByRole('region', { name: 'Work by outcome' })
const lines = (): readonly HTMLElement[] => [...list().querySelectorAll<HTMLElement>('tr[data-row-id]')]
const goals = (): readonly HTMLElement[] => lines().filter((el) => el.dataset['rowId']?.startsWith('group ') === false)
const groups = (): readonly string[] => screen.getAllByTestId('goals-group').map((el) => el.textContent.replace(/^[▾▸]/, ''))
const row = (words: string): HTMLElement => {
  const found = goals().find((el) => el.textContent.includes(words))
  if (found === undefined) throw new Error(`No row says ${words}`)
  return found
}
const listed = (): Promise<void> => waitFor(() => { expect(goals().length).toBeGreaterThan(0) })
const counts = (): string => screen.getByTestId('goals-counts').textContent
const escape = (): void => { fireEvent.keyDown(document.body, { key: 'Escape' }) }

async function openTab(client: ReaderClient, range = 'All', project?: string): Promise<void> {
  const index = await client.getIndexView({ range: 'all', brush: null, asOf: AS_OF, timeZone: 'UTC', hiddenSourceLabels: [], filters: [] })
  const id = index.ok ? index.value.projectGalaxies.find((g) => project === undefined || g.project.name === project)?.project.id : undefined
  window.history.replaceState(null, '', `#/project/${encodeURIComponent(id ?? '')}`)
  render(<App reader={{ client, onNote: () => () => undefined }} />)
  fireEvent.mouseDown(screen.getByRole('tab', { name: range }))
  fireEvent.mouseDown(tab())
}

it('opens on the refused work, with every other group counted and closed', async () => {
  const { client } = await app([...REFUSED.logs, ...UNKNOWN.logs, ...LISTED.logs])
  await openTab(client)
  await listed()
  expect(counts()).toBe(`28 goals: 2 not shipped, ${String(LISTED.approved + LISTED.unreviewed + 1)} unknown, 0 shipped`)
  expect(groups()).toEqual(['✕Not shipped2', `?Unknown: no review answer${String(LISTED.unreviewed)}`, `?Unknown: no confirmed use${String(LISTED.approved + 1)}`])
  expect(goals().map((el) => el.textContent)).toEqual([
    // The one forgotten longest leads.
    expect.stringMatching(/^Add a retry to the upload step\.✕ Not shipped · no correctionNext: Correct attempt 1.*1Est\. \$[\d.]+\d+ tok$/),
    expect.stringMatching(/^Split the upload page.*✕ Not shipped · no correction/),
  ])
  expect(row('Add a retry').querySelector('[title^="Correct attempt 1, then use the result in a separate run"]')?.textContent).toBe('Next: Correct attempt 1')
  expect(screen.getByTestId('goals-range-note').textContent).toMatch(/count all its runs, those outside too/)
})

it('opens a goal’s own page, and Escape and Back return to the same groups, scroll and row', async () => {
  const { client } = await app([...REFUSED.logs, ...UNKNOWN.logs, ...LISTED.logs])
  await openTab(client)
  await listed()
  fireEvent.click(row('Add a retry'))
  await waitFor(() => { expect(screen.getByTestId('delivery-answer').textContent).toBe('✕Not shipped') })
  expect(screen.getByTestId('topbar-breadcrumb').textContent).toBe('All projects›projects›Did it ship?')
  escape()
  await listed()
  expect(tab().getAttribute('aria-selected')).toBe('true')

  fireEvent.click(lines().find((el) => el.dataset['rowId'] === 'group unknown-use') ?? document.body)
  const viewport = (): Element => list().querySelector('[data-slot="table-viewport"]') ?? document.body
  act(() => {
    viewport().scrollTop = 600
    viewport().dispatchEvent(new Event('scroll'))
  })
  const picked = await waitFor(() => row('Cache the exchange rates'))
  const id = picked.dataset['rowId']
  fireEvent.click(picked)
  await waitFor(() => { expect(screen.getByTestId('delivery-answer').textContent).toBe('?Unknown') })
  await act(async () => new Promise<void>((done) => {
    window.addEventListener('popstate', () => { done() }, { once: true })
    window.history.back()
  }))
  await listed()
  expect(viewport().scrollTop).toBe(600)
  expect(list().querySelector<HTMLElement>('tr[data-selected="true"]')?.dataset['rowId']).toBe(id)
})

it.each(['Back', 'Escape'] as const)('%s from “Did it ship?” and then from its run returns to the runs table’s sort, scroll and row', async (way) => {
  const { client } = await app([...REFUSED.logs, ...UNKNOWN.logs, ...LISTED.logs])
  await openTab(client)
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Totals & runs' }))
  const runs = (): HTMLElement => screen.getByRole('region', { name: 'Runs' })
  const rows = (): readonly HTMLElement[] => [...runs().querySelectorAll<HTMLElement>('tr[data-row-id]')]
  const title = (): HTMLElement => within(runs()).getByRole('columnheader', { name: /^TITLE/ })
  const viewport = (): Element => runs().querySelector('[data-slot="table-viewport"]') ?? document.body
  const goBack = async (): Promise<void> => {
    if (way === 'Escape') {
      escape()
      return
    }
    await act(async () => new Promise<void>((done) => {
      window.addEventListener('popstate', () => { done() }, { once: true })
      window.history.back()
    }))
  }
  await waitFor(() => { expect(rows().length).toBeGreaterThan(0) })
  fireEvent.click(within(title()).getByRole('button'))
  act(() => {
    viewport().scrollTop = 600
    viewport().dispatchEvent(new Event('scroll'))
  })
  const picked = rows()[12]
  const id = picked?.dataset['rowId']
  fireEvent.click(picked ?? document.body)
  fireEvent.click(await screen.findByRole('button', { name: 'Did it ship?' }))
  await screen.findByTestId('delivery-answer')
  await goBack()
  await screen.findByTestId('screen-record')
  await goBack()
  await waitFor(() => { expect(rows().length).toBeGreaterThan(0) })
  expect({ sort: title().getAttribute('aria-sort'), scroll: viewport().scrollTop, row: runs().querySelector<HTMLElement>('tr[aria-selected="true"]')?.dataset['rowId'] })
    .toEqual({ sort: 'ascending', scroll: 600, row: id })
})

it('keeps the group being read open, and the goal marked, when a refresh changes the list', async () => {
  const { client } = await app([...REFUSED.logs, ...UNKNOWN.logs])
  const told = new Set<Parameters<ReaderClient['subscribe']>[0]>()
  let change = (rows: readonly DeliveryRow[]): readonly DeliveryRow[] => rows.filter((r) => r.status !== 'not-shipped')
  const changing: ReaderClient = {
    ...client,
    subscribe: (hear) => {
      told.add(hear)
      const stop = client.subscribe(hear)
      return () => {
        told.delete(hear)
        stop()
      }
    },
    getDeliveryList: async (...args) => {
      const reply = await client.getDeliveryList(...args)
      return reply.ok ? { ...reply, value: { ...reply.value, rows: change(reply.value.rows) } } : reply
    },
  }
  await openTab(changing)
  await listed()
  expect(groups()).toEqual(['✕Not shippednone', '?Unknown: no confirmed use1'])
  const id = goals()[0]?.dataset['rowId'] ?? ''

  // A refusal arrives. It is counted on top, and the open group stays open.
  change = (rows) => rows
  act(() => { for (const hear of told) hear({ kind: 'index-changed', indexVersion: 99, projectIds: 'all', runIds: 'all' }) })
  await waitFor(() => { expect(groups()).toEqual(['✕Not shipped1', '?Unknown: no confirmed use1']) })
  expect(goals().map((el) => el.dataset['rowId'])).toEqual([id])

  // A push while its page is open gives the goal one more commit.
  fireEvent.click(goals()[0] ?? document.body)
  await screen.findByTestId('delivery-answer')
  change = (rows) => rows.map((r) => (r.id === id ? { ...r, id: `0000000 ${id}` } : r))
  escape()
  await listed()
  expect(list().querySelector<HTMLElement>('tr[data-selected="true"]')?.dataset['rowId']).toBe(`0000000 ${id}`)
})

it('finds the opened goal again when a log spells its commit longer, and no other with a like address', () => {
  expect(sameGoalId([{ id: 'abcdeff2' }, { id: 'abcdeff1234' }], 'abcdeff1')).toBe('abcdeff1234')
  expect(sameGoalId([{ id: 'https://github.com/example-org/example-app/pull/12' }], 'https://github.com/example-org/example-app/pull/1')).toBeNull()
})

it('shows the step and not the reason before it, and says when a filter hides the work', () => {
  expect(shortNext('No log shows the commit of attempt 1, so an answer recorded here could later count for another result. Hand attempt 1 over again in a run whose log shows the commit.')).toBe('Hand attempt 1 over again in a run whose log shows the commit')
  const list = { hasHandoffs: true, runsInScope: 1 }
  expect(emptyText(list, { filters: [], hiddenSourceLabels: ['laptop'] }, 'all')).toBe('No run that passes the filters worked on a pull request or a commit.')
  expect(emptyText({ ...list, runsInScope: 0 }, { filters: [], hiddenSourceLabels: ['laptop'] }, 'all')).toMatch(/filter/i)
})

it('opens one of two pull requests that a single run made, and keeps it through the run behind it', async () => {
  const { client } = await app([...REFUSED.logs, ...LISTED.logs])
  await openTab(client)
  await listed()
  fireEvent.click(row('Split the upload page'))
  await waitFor(() => { expect(screen.getByTestId('delivery-answer').textContent).toBe('✕Not shipped') })
  expect(decodeURIComponent(window.location.hash)).toContain(`?pr=${PAIR_PRS[1]}`)
  // A link is kept with a run, and this run has two goals: it would join them.
  expect(screen.queryByLabelText('Pull request address or commit')).toBeNull()
  fireEvent.click(within(screen.getByTestId('delivery-broken')).getByRole('button'))
  await screen.findByTestId('screen-record')
  escape()
  await waitFor(() => { expect(screen.getByTestId('delivery-answer').textContent).toBe('✕Not shipped') })
  escape()
  await listed()
})

it('keeps the pull request or commit in the address, and drops one it cannot read', () => {
  const route = { screen: 'delivery', runId: 'claude_code:a/b', goal: PAIR_PRS[1] } as const
  expect(parseHash(hashOf(route))).toEqual(route)
  expect(parseHash(hashOf({ ...route, goal: '5d6e7f8' }))).toEqual({ ...route, goal: '5d6e7f8' })
  expect(parseHash('#/delivery/run-1?pr=nonsense')).toEqual({ screen: 'delivery', runId: 'run-1' })
  expect(parseHash('#/run/run-1')).toEqual({ screen: 'record', runId: 'run-1' })
})

it('records a use and returns to the project with only its shipped goal', async () => {
  vi.useRealTimers()
  const { client } = await app(SHARED_CHECKOUT.logs)
  await openTab(client, 'All', SHARED_CHECKOUT.project.maker)
  await listed()
  expect(counts()).toBe('1 goal: 0 not shipped, 1 unknown, 0 shipped')
  expect(goals().map((el) => el.dataset['rowId'])).toEqual([SHARED_CHECKOUT.commit])
  fireEvent.click(row('Sort the shipment list.'))
  await waitFor(() => { expect(screen.getByTestId('delivery-answer').textContent).toBe('?Unknown') })
  fireEvent.change(screen.getByRole('combobox', { name: /^Where/ }), { target: { value: SHARED_CHECKOUT.user } })
  fireEvent.click(screen.getByRole('button', { name: 'Record it' }))
  await waitFor(() => { expect(screen.getByTestId('delivery-answer').textContent).toBe('✓Shipped') })
  escape()
  await waitFor(() => { expect(counts()).toBe('1 goal: 0 not shipped, 0 unknown, 1 shipped') })
  const shipped = lines().find((el) => el.dataset['rowId'] === 'group shipped')
  if (shipped?.getAttribute('aria-expanded') === 'false') fireEvent.click(shipped)
  expect(groups()).toEqual(['✕Not shippednone', '✓Shipped1'])
  expect(goals().map((el) => el.dataset['rowId'])).toEqual([SHARED_CHECKOUT.commit])
})

const NO_MARKS: readonly MadeLog[] = UNKNOWN.logs.slice(1)
it.each([
  ['no log shows a pull request or a commit', NO_MARKS, 'All', 'No log of this project shows a pull request or a commit, so there is no work to follow here.'],
  ['none is in the range', REFUSED.logs, '24h', 'No run in this time range worked on a pull request or a commit. Older work may show under All.'],
])('says so when %s', async (_name, logs, range, words) => {
  const { client } = await app(logs)
  await openTab(client, range)
  await waitFor(() => { expect(screen.getByTestId('goals-tab').dataset['state']).toBe('empty') })
  expect(counts()).toBe(words)
})

it('says that it is loading, then why it could not', async () => {
  const { client } = await app(REFUSED.logs)
  let fail: () => void = () => undefined
  const broken: ReaderClient = { ...client, getDeliveryList: () => new Promise((done) => { fail = () => { done({ ok: false, error: { kind: 'internal', why: 'made up' } }) } }) }
  await openTab(broken)
  await waitFor(() => { expect(counts()).toBe('Loading…') })
  await screen.findByRole('grid', { busy: true })
  act(() => { fail() })
  expect((await screen.findByRole('alert')).textContent).toBe('Could not list this project\'s work (internal).')
})
