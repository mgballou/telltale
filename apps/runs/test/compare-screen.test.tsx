// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { costEstimateOf, duration, instant, NO_USAGE } from 'agent-logs'
import type { ScanIndexEntry } from 'agent-logs'
import { afterEach, expect, it, vi } from 'vitest'

import { App } from '../src/App'
import { dateLabel, paired, trailing } from '../src/compare/dates'
import type { EventMessage, ReplyMessage, SearchResult, SourcesView } from '../src/reader/api'
import { readerClient } from '../src/reader/client'
import { checkCompareViewRequest, compareViewOf } from '../src/reader/compare-view'
import { sourceOfFolder } from '../src/reader/sources'
import { hashOf, parseHash } from '../src/routes'
import { billing, BILLING, entry, HOUR, NO_RATE, priced, PROJECTS, unmeasured, WEB } from './project-fixtures'

// The canvas layers need a native drawing context, which jsdom lacks.
vi.mock('../src/galaxy/galaxy-field', () => ({ GalaxyField: () => null }))
vi.mock('../src/compare/sparkline', async (original) => ({ ...await original<object>(), Sparkline: () => null }))
vi.mock('../src/strip/time-strip', () => ({ TimeStrip: () => null }))

it('round trips a scoped comparison and both half-open periods', () => {
  const route = {
    screen: 'compare', projectId: WEB,
    periods: {
      periodA: { start: instant(1000), end: instant(2000) },
      periodB: { start: instant(3000), end: instant(5000) },
    },
  } as const
  expect(parseHash(hashOf(route))).toEqual(route)
  expect(parseHash('#/compare?a=9,2&b=3,4')).toEqual({ screen: 'compare' })
})

const day = (d: number): number => new Date(2026, 10, d).getTime()
const meta = { indexVersion: 1, scanning: false, elapsed: duration(1) }

function mount(entries: ScanIndexEntry[], hash = '#/compare', today = day(21)) {
  vi.useFakeTimers({ toFake: ['Date'], now: today })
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
      const sources: SourcesView = {
        sourceLabelCount: 1,
        sources: [{ ...sourceOfFolder({ path: '/fixture', runner: 'codex' }), minStartedAt: instant(Math.min(day(2), ...entries.map(e => e.startedAt))), maxEndedAt: instant(day(21)) }],
        storedCopyBytesBySource: {},
        storagePolicy: { keepCopy: false, excludePatterns: [], estimatedCopyBytes: 0, storedCopyBytes: 0 },
      }
      if (call === 'getSourcesView') {
        hear({ id, ok: true, result: sources, meta })
        return
      }
      if (call === 'search') {
        const result: SearchResult = {
          query: 'web', runs: [], matchedRunIds: [], matchedByDay: [], files: [], tools: [],
          filterSuggestions: [{ id: 'web', kind: 'project', value: WEB, label: 'project: web-app' }],
        }
        hear({ id, ok: true, result, meta })
        return
      }
      if (call !== 'getCompareView') {
        hear({ id, ok: false, error: { kind: 'invalid-request', field: 'call', why: 'unused in comparison fixture' } })
        return
      }
      const request = checkCompareViewRequest(params)
      if (!request.ok) throw new Error(request.error.kind)
      const reply = compareViewOf(request.value, { entries, projects: PROJECTS })
      hear(reply.ok ? { id, ok: true, result: reply.value, meta } : { id, ok: false, error: reply.error })
    },
  })
  render(<App reader={{ client, onNote: () => () => undefined }} />)
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

const rows = (): string[][] => Array.from(document.querySelectorAll('tbody tr'), row =>
  Array.from(row.querySelectorAll('th, td'), cell => cell.textContent).slice(0, 4))

it('compares only this project, coloring falling wait duration even when the count rises', async () => {
  mount([
    entry(day(8), { waitCount: 1, totalWaitDuration: duration(4 * HOUR) }),
    billing(day(10)),
    entry(day(15), { waitCount: 3, totalWaitDuration: duration(HOUR) }),
  ], '#/compare/' + encodeURIComponent(WEB))
  await screen.findByRole('heading', { name: 'web-app · Nov 8 – 14 vs Nov 15 – 21' })
  expect(rows()[0]).toEqual(['runs', '1', '1', '0%'])
  expect(rows()[4]).toEqual(['waited on you', '1 · 4h', '3 · 1h', '-75%'])
  expect(screen.getByLabelText('75% less wait time').className).toContain('text-good')
  expect(document.querySelectorAll('tbody [data-polarity="neutral"]')).toHaveLength(4)
  expect(screen.getByTestId('topbar-range').dataset['active']).toBe('false')
  fireEvent.click(screen.getByRole('button', { name: 'web-app' }))
  await waitFor(() => { expect(location.hash).toBe('#/project/' + encodeURIComponent(WEB)) })
})

it('keeps partial prices and missing usage distinct from zero', async () => {
  mount([entry(day(9)), entry(day(10), { costEstimate: NO_RATE }), unmeasured(day(16))])
  await screen.findByText('Est. $1.00+ (1 unpriced)')
  expect(rows()[3]).toEqual(['est. $', 'Est. $1.00+ (1 unpriced)', 'unmeasured', '—'])
  expect(rows()[1]?.slice(2)).toEqual(['unmeasured', '—'])
})

it('shows the reason beside an automated review with no token price', async () => {
  const costEstimate = costEstimateOf([{ model: 'codex-auto-review', tokens: { ...NO_USAGE, inputTokens: 100 } }])
  mount([entry(day(16), { costEstimate, primaryModel: 'codex-auto-review' })])
  await screen.findByRole('heading', { name: 'All projects · Nov 8 – 14 vs Nov 15 – 21' })
  expect(rows()[3]?.[2]).toBe('Est. — (codex-auto-review has no public per-token rate for automated safety checks)')
})

it('shows no changes for an empty second period and opens the prefilled baseline', async () => {
  mount([billing(day(12), { waitCount: 1, totalWaitDuration: duration(HOUR) })])
  await screen.findByText('Est. $0.00')
  expect(rows().map(row => row[2])).toEqual(['0', '0', '0h', 'Est. $0.00', '0 · 0h'])
  expect(rows().map(row => row[3])).toEqual(Array(5).fill('—'))
  fireEvent.click(screen.getByRole('button', { name: /^Period B/ }))
  await screen.findByText('0 runs in Period B')
  fireEvent.click(screen.getByText('Last 14d'))
  await screen.findByText('Select window to compare to')
  fireEvent.click(screen.getByText('Apply'))
  await screen.findByRole('heading', { name: 'All projects · Oct 25 – Nov 7 vs Nov 8 – 21' })
  expect(parseHash(location.hash)).toMatchObject({
    periods: { periodA: { start: day(-6), end: day(8) }, periodB: { start: day(8), end: day(22) } },
  })
})

it('rejects inverted picks, pairs custom dates and keeps B when editing A', async () => {
  mount([entry(day(9)), entry(day(19))])
  await screen.findByText('runs')
  const pick = (d: string): HTMLButtonElement => screen.getByText(d, { selector: 'button' })
  fireEvent.click(screen.getByRole('button', { name: /^Period B/ }))
  expect(pick('1').disabled).toBe(true)
  expect(pick('22').disabled).toBe(true)
  fireEvent.click(pick('18'))
  fireEvent.click(pick('17'))
  expect(screen.getByRole('alert').textContent).toBe('Start must precede end')
  expect(location.hash).toBe('#/compare')
  fireEvent.click(pick('20'))
  await screen.findByText('Select window to compare to')
  expect(screen.getByRole('button', { name: /^Period A/ }).textContent).toBe('Nov 15 – 17, 2026')
  fireEvent.click(pick('8'))
  fireEvent.click(pick('9'))
  await screen.findByRole('heading', { name: 'All projects · Nov 8 – 9 vs Nov 18 – 20' })
  expect(parseHash(location.hash)).toMatchObject({
    periods: { periodA: { start: day(8), end: day(10) }, periodB: { start: day(18), end: day(21) } },
  })

  fireEvent.click(screen.getByRole('button', { name: /^Period A/ }))
  fireEvent.click(pick('10'))
  fireEvent.click(pick('11'))
  await screen.findByRole('heading', { name: 'All projects · Nov 10 – 11 vs Nov 18 – 20' })
  expect(parseHash(location.hash)).toMatchObject({
    periods: { periodA: { start: day(10), end: day(12) }, periodB: { start: day(18), end: day(21) } },
  })
})

it('uses red for more time waiting and neutral dashes for zero on either side', async () => {
  mount([
    entry(day(10), { waitCount: 2, totalWaitDuration: duration(HOUR), activeDuration: duration(0) }),
    entry(day(18), { waitCount: 1, totalWaitDuration: duration(2 * HOUR), tokensTotal: 0 }),
  ])
  expect((await screen.findByLabelText('100% more wait time')).className).toContain('text-bad')
  expect(rows().map(r => r[3])).toEqual(['0%', '—', '—', '0%', '+100%'])
})

it('uses whole local days for a year boundary and the preceding week', () => {
  const at = (d: number) => instant(new Date(2026, 11, d).getTime())
  const { periodA, periodB } = paired({ start: at(28), end: at(35) })
  expect(periodA).toEqual({ start: at(21), end: at(28) })
  expect(dateLabel(periodB)).toBe('Dec 28, 2026 – Jan 3, 2027')
})

it('drops both unconfirmed dates on Escape', async () => {
  mount([])
  await screen.findByText('runs')
  fireEvent.click(screen.getByRole('button', { name: /^Period B/ }))
  fireEvent.click(screen.getByText('Last 30d'))
  await screen.findByText('Select window to compare to')
  fireEvent.keyDown(document, { key: 'Escape' })
  await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull() })
  expect(screen.getByRole('button', { name: /^Period B/ }).textContent).toBe('Nov 15 – 21, 2026')
  expect(location.hash).toBe('#/compare')
})

it.each([
  ['#/compare', 'All projects', '1', '0%'],
  ['#/compare/' + encodeURIComponent(BILLING), 'billing-api', '0', '—'],
])('keeps Index chips on %s', async (hash, title, count, change) => {
  mount([entry(day(8)), billing(day(8)), entry(day(15)), billing(day(15))], '#/')
  Element.prototype.scrollIntoView = () => undefined
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'web' } })
  fireEvent.click(await screen.findByRole('option', { name: /project: web-app/ }))
  await screen.findByText('project: web-app')

  location.hash = hash
  await screen.findByRole('heading', { name: new RegExp('^' + title) })
  await waitFor(() => { expect(rows()[0]).toEqual(['runs', count, count, change]) })
  screen.getByText('project: web-app')
})

it('suppresses the change from a priced positive baseline to a priced zero', async () => {
  mount([entry(day(8)), entry(day(15), { costEstimate: priced(0) })])
  await screen.findByText('Est. $0.00')
  expect(rows()[3]).toEqual(['est. $', 'Est. $1.00', 'Est. $0.00', '—'])
})

it('shows positive sub-cent estimates with their change', async () => {
  mount([
    entry(day(8), { costEstimate: priced(0.001) }),
    entry(day(15), { costEstimate: priced(0.002) }),
  ])
  await screen.findByText('+100%')
  expect(rows()[3]).toEqual(['est. $', 'Est. <$0.01', 'Est. <$0.01', '+100%'])
})

const santiagoDay = (d: number, h = 0, m = 0): ReturnType<typeof instant> =>
  instant(new Date(2026, 8, d, h, m).getTime())

it('excludes the next day after selecting the midnight clock-change day', async () => {
  vi.stubEnv('TZ', 'America/Santiago')
  expect(new Date(santiagoDay(6)).getHours()).toBe(1)
  const periodB = { start: santiagoDay(6), end: santiagoDay(7) }
  const initial = hashOf({ screen: 'compare', periods: {
    periodA: { start: santiagoDay(5), end: santiagoDay(6) }, periodB,
  } })
  mount([entry(santiagoDay(5, 0, 30)), entry(santiagoDay(6, 1, 30)), entry(santiagoDay(7, 0, 30))], initial, santiagoDay(10))
  await waitFor(() => { expect(rows()[0]).toEqual(['runs', '1', '1', '0%']) })
  fireEvent.click(screen.getByRole('button', { name: /^Period B/ }))
  const sixth = screen.getByText('6', { selector: 'button' })
  fireEvent.click(sixth)
  fireEvent.click(sixth)
  await screen.findByText('Select window to compare to')
  fireEvent.click(screen.getByText('Apply'))
  expect(parseHash(location.hash)).toMatchObject({ periods: {
    periodA: { start: santiagoDay(5), end: santiagoDay(6) }, periodB,
  } })
  await waitFor(() => { expect(rows()[0]).toEqual(['runs', '1', '1', '0%']) })
})

it('normalizes both boundaries of trailing windows around a midnight clock change', () => {
  vi.stubEnv('TZ', 'America/Santiago')
  vi.useFakeTimers({ toFake: ['Date'], now: santiagoDay(6, 12) })
  expect(trailing(1)).toEqual({ start: santiagoDay(6), end: santiagoDay(7) })
  expect(paired({ start: santiagoDay(6), end: santiagoDay(7) }).periodA)
    .toEqual({ start: santiagoDay(5), end: santiagoDay(6) })
})
