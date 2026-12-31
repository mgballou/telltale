// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { duration } from 'agent-logs'
import type { ScanIndexEntry } from 'agent-logs'
import { userEvent } from '@testing-library/user-event'
import { App } from '../src/App'
import { TooltipCard } from '../src/components/primitives/tooltip'
import * as field from '../src/galaxy/galaxy-field'
import { runTooltipOf } from '../src/galaxy/run-tooltip'
import { indexRowOf } from '../src/reader/index-view'
import { StackedBar } from '../src/components/stacked-bar'
import type { EventMessage, ReplyMessage } from '../src/reader/api'
import { readerClient } from '../src/reader/client'
import { checkProjectViewRequest, projectViewOf } from '../src/reader/project-view'
import { DAY, entry, NO_RATE, PROJECTS, tools, unmeasured, WEB } from './project-fixtures'

it('sizes segments by their values and exposes a narrow segment on focus and hover', async () => {
  const user = userEvent.setup()
  render(<StackedBar segments={[
    { id: 'Read', value: 398, sharePercent: 99.5, color: '#DD442B', label: 'Read 99.5%' },
    { id: 'Web', value: 2, sharePercent: 0.5, color: '#2DD4BF', label: 'Web 0.5%' },
  ]} />)
  const segment = screen.getByLabelText('Web: 0.5%')
  expect(screen.getAllByRole('listitem').map((el) => el.style.flexGrow)).toEqual(['398', '2'])
  await user.tab()
  expect(document.activeElement).toBe(screen.getByLabelText('Read: 99.5%'))
  await user.tab()
  expect(document.activeElement).toBe(segment)
  expect(screen.getByRole('tooltip').textContent).toBe('Web · 2 (0.5%)')
  fireEvent.keyDown(segment, { key: 'Escape' })
  expect(screen.queryByRole('tooltip')).toBeNull()
  fireEvent.mouseEnter(segment)
  expect(screen.getByRole('tooltip').textContent).toBe('Web · 2 (0.5%)')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function openProject(entries: ScanIndexEntry[], id: string = WEB) {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ setTransform: vi.fn() } as unknown as CanvasRenderingContext2D)
  vi.stubGlobal('ResizeObserver', class {
    observe = vi.fn()
    unobserve = vi.fn()
    disconnect = vi.fn()
  })
  window.history.replaceState(null, '', `#/project/${encodeURIComponent(id)}`)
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
  return () => {
    receive({ event: { kind: 'index-changed', indexVersion: 2, projectIds: 'all', runIds: 'all' } })
  }
}

it('loads the project hash, keeps the galaxy across tabs and refreshes totals on range and index changes', async () => {
  const user = userEvent.setup()
  const entries = [entry(Date.now() - 3 * DAY, { toolCounts: tools({ Read: 3, Web: 1 }) })]
  const changed = openProject(entries)
  const strip = screen.getByTestId('stat-strip')
  expect(strip.textContent).toContain('—')
  await screen.findByText('$1.00')
  expect(screen.getByTestId('topbar-breadcrumb').textContent).toContain('web-app')
  expect(screen.getAllByTestId('stat-cell').map((cell) => cell.dataset['label'])).toEqual(['EST.', 'RUNS', 'WALL', 'ACTIVE', 'TOKENS'])
  expect(screen.getByLabelText('Project details').textContent).not.toMatch(/plan/i)
  expect(screen.getByText('Compare periods').closest('button')?.disabled).toBe(false)
  screen.getByText('claude-opus-5 1')
  screen.getByText('Read 75%')
  screen.getByText('Web 25%')
  const canvas = screen.getByTestId('galaxy-canvas')
  expect(screen.getByTestId('galaxy-field').dataset['mode']).toBe('project')
  await user.click(screen.getByText('Trends'))
  expect(screen.queryByTestId('stat-strip')).toBeNull()
  expect(screen.getByTestId('galaxy-canvas')).toBe(canvas)
  await user.click(screen.getByText('Totals & runs'))
  await user.click(screen.getByText('24h'))
  await screen.findAllByText('No runs in range')
  screen.getByText('No steps recorded')
  screen.getByLabelText('RUNS: 0')
  entries.push(unmeasured(Date.now()))
  act(changed)
  await screen.findByLabelText('RUNS: 1')
  expect(screen.getByTestId('stat-strip').textContent).toContain('Est. —')
  screen.getByLabelText('EST.: Est. — (unmeasured)')
  screen.getByLabelText('TOKENS: — (unmeasured)')
})

it('returns from the comparison to the project on Escape', async () => {
  const user = userEvent.setup()
  openProject([entry(Date.now())])
  await screen.findByText('$1.00')
  await user.click(screen.getByRole('button', { name: 'Compare periods' }))
  await screen.findByTestId('screen-compare')
  await user.keyboard('{Escape}')
  expect(window.location.hash).toBe(`#/project/${encodeURIComponent(WEB)}`)
})

it('shows the priced part and how many runs are unpriced', async () => {
  openProject([entry(Date.now()), entry(Date.now(), { costEstimate: NO_RATE })])
  await screen.findByText('$1.00+')
  screen.getByText('(1 unpriced)')
})

it('keeps fully unpriced project totals compact and explains the cost once', async () => {
  const user = userEvent.setup()
  const why = 'codex-auto-review is a Codex internal model with no public API price.'
  const costEstimate = {
    kind: 'unpriced' as const,
    unpricedModels: ['codex-auto-review'],
    why,
    priceTableVersion: NO_RATE.priceTableVersion,
  }
  const now = Date.now()
  openProject([entry(now - 1000, { costEstimate }), entry(now, { costEstimate })])
  const cost = await screen.findByRole('group', { name: `EST.: Est. — (${why})` })
  expect(screen.getAllByTestId('stat-cell').map((cell) => cell.dataset['label'])).toEqual(['EST.', 'RUNS', 'WALL', 'ACTIVE', 'TOKENS'])
  expect.soft(cost.textContent).toBe('EST.Est. —(unpriced)')
  await user.hover(cost)
  expect(screen.getByRole('tooltip').textContent).toBe(why)
})

it('links back to the Index for an unknown project', async () => {
  openProject([], 'unknown')
  expect((await screen.findByRole('alert')).textContent).toContain('Project not found')
  expect(screen.getByRole('link').getAttribute('href')).toBe('#/')
})

it('distinguishes unmeasured galaxy usage from measured zero', () => {
  const missing = unmeasured(Date.now())
  const zero = entry(Date.now(), { tokensTotal: 0, costEstimate: missing.costEstimate })
  const { rerender } = render(<TooltipCard content={runTooltipOf(indexRowOf(missing))} />)
  screen.getByText('tokens unmeasured')
  expect(screen.queryByText('0 tok')).toBeNull()
  rerender(<TooltipCard content={runTooltipOf(indexRowOf(zero))} />)
  screen.getByText('0 tok')
})

it('returns to the originating project after Back restores an earlier dot-opened run', async () => {
  const user = userEvent.setup()
  const first = entry(Date.now())
  const entries = [first, entry(Date.now() - 1)]
  vi.spyOn(field, 'GalaxyField').mockImplementation(({ view, onClickRun }) => (
    <div>{view?.projectGalaxies.flatMap((galaxy) => galaxy.runs.map(({ row }, i) => (
      <button key={row.runId} onClick={() => onClickRun?.(row)}>Run {i + 1}</button>
    )))}</div>
  ))
  openProject(entries)
  await user.click(await screen.findByRole('button', { name: 'Run 1' }))
  await screen.findByTestId('route-record')
  await user.keyboard('{Escape}')
  await user.click(await screen.findByRole('button', { name: 'Run 2' }))
  await screen.findByTestId('route-record')
  const traverse = async (delta: number) => {
    await act(async () => new Promise<void>((resolve) => {
      window.addEventListener('popstate', () => {
        resolve()
      }, { once: true })
      window.history.go(delta)
    }))
  }
  await traverse(-1)
  await screen.findByTestId('route-project')
  await traverse(-1)
  await screen.findByTestId('route-record')
  await traverse(1)
  await screen.findByTestId('route-project')
  await traverse(-1)
  expect(window.location.hash).toBe(`#/run/${first.runId}`)
  await user.keyboard('{Escape}')
  await screen.findByTestId('route-project')
})
