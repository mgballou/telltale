// @vitest-environment jsdom
// Compare's galaxies, daily charts and mix bars on the real route, over the real reader client and
// the reader's own `compareViewOf`, with fictional runs. The canvases have a size and a 2D context
// that draws nothing; what each drew is read from its `data-state`.

import { cleanup, render, screen, within } from '@testing-library/react'
import { duration } from 'agent-logs'
import type { ScanIndexEntry } from 'agent-logs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { App } from '../src/App'
import type { EventMessage, ReplyMessage } from '../src/reader/api'
import { readerClient } from '../src/reader/client'
import { checkCompareViewRequest, compareViewOf } from '../src/reader/compare-view'
import { entry, PROJECTS, tools, WEB } from './project-fixtures'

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

const SCOPED = '#/compare/' + encodeURIComponent(WEB)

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
