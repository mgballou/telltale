// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { duration, instant } from 'agent-logs'
import type { ScanIndexEntry } from 'agent-logs'
import { afterEach, expect, it, vi } from 'vitest'

import { App } from '../src/App'
import { dateLabel, paired } from '../src/compare/dates'
import type { EventMessage, ReplyMessage, SourcesView } from '../src/reader/api'
import { readerClient } from '../src/reader/client'
import { checkCompareViewRequest, compareViewOf } from '../src/reader/compare-view'
import { sourceOfFolder } from '../src/reader/sources'
import { hashOf, parseHash } from '../src/routes'
import { billing, entry, HOUR, NO_RATE, PROJECTS, unmeasured, WEB } from './project-fixtures'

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

function mount(entries: ScanIndexEntry[], hash = '#/compare') {
  vi.useFakeTimers({ toFake: ['Date'], now: day(21) })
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
        sources: [{ ...sourceOfFolder({ path: '/fixture', runner: 'codex' }), minStartedAt: instant(day(2)), maxEndedAt: instant(day(21)) }],
        storagePolicy: { keepCopy: false, excludePatterns: [], estimatedCopyBytes: 0, storedCopyBytes: 0 },
      }
      if (call !== 'getCompareView') {
        hear({ id, ok: true, result: call === 'getSourcesView' ? sources : null, meta })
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
