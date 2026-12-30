// @vitest-environment jsdom
// The record page's step table and step detail over a scripted reader. Every run here is made up.

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { Step } from 'agent-logs'
import { dollars, PRICES_VERSION } from 'agent-logs'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Reply } from '../src/reader/api'
import { RecordController } from '../src/record/controller'
import { StepDetail } from '../src/record/step-detail'
import { StepTable } from '../src/record/step-table'
import { diffLines } from '../src/record/diff-lines'
import { agent, at, META, scripted, stepRow, turn, UNPRICED, viewOf, wait, waitRow } from './record-fixtures'

const ROW = 30
const VIEW = 400

beforeAll(() => {
  Element.prototype.scrollIntoView = () => undefined
  Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
    if (typeof options === 'object') this.scrollTop = options.top ?? 0
    this.dispatchEvent(new Event('scroll'))
  }
  // The virtualizer scrolls no further than the content, which jsdom measures as nothing.
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return Number(this.querySelector('[role="grid"]')?.getAttribute('aria-rowcount') ?? 0) * ROW
    },
  })
})

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.getAttribute('data-slot') === 'table-viewport' ? VIEW : ROW
  })
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(820)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.getAttribute('data-slot') === 'table-viewport' ? VIEW : ROW
  })
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const h = this.getAttribute('data-slot') === 'table-viewport' ? VIEW : ROW
    return { x: 0, y: 0, top: 0, left: 0, right: 820, bottom: h, width: 820, height: h, toJSON: () => ({}) }
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const flush = async (): Promise<void> => {
  await act(async () => {
    await new Promise((done) => setTimeout(done, 0))
  })
}

const W = wait('w-1', 2.5, 3.7)
const SUB = agent('sub-1', 3.8, 5)
const ROWS = [
  stepRow(1, 0, 'Read'),
  stepRow(2, 1, 'Command', { command: 'make check', isError: true }),
  stepRow(3, 2, 'Edit', { costShare: UNPRICED, diffStats: { added: 2, removed: 1 } }),
  waitRow(W),
  stepRow(4, 4, 'Web', { sessionId: 'sub-1', queryOrUrl: 'made-up query' }),
]
const view = viewOf({ rows: ROWS, subAgents: [SUB], turns: [turn('t-2', 3.7, 'made-up follow-up ask')] })

const row = (id: string): HTMLElement => {
  const el = document.querySelector<HTMLElement>(`tr[data-row-id="${id}"]`)
  if (el === null) throw new Error(`no row ${id}`)
  return el
}
const cells = (id: string): string[] => within(row(id)).getAllByRole('cell', { hidden: true }).map((c) => c.textContent)

describe('StepTable', () => {
  function shown(controller = new RecordController()) {
    render(<StepTable client={null} view={view} controller={controller} />)
    return controller
  }

  it('lists steps and waits in time order, est. $ before tokens', () => {
    shown()
    expect([...document.querySelectorAll('th')].map((th) => th.textContent)).toEqual(['#', 'time', 'tool', 'Est. $', 'tokens', 'summary'])
    expect(cells('s-1')).toEqual(['1', expect.stringMatching(/^\d\d:00:00$/), 'Read', '$0.012', '12,904', 'made-up step 1'])
  })

  it('reads a wait in red with no dot and no number', () => {
    shown()
    expect(row('w-1').dataset['tone']).toBe('wait')
    expect(cells('w-1')).toEqual(['—', expect.stringMatching(/^\d\d:02:30$/), '– – Wait', '—', '—', 'waited on you 1m 12s'])
    expect(row('w-1').querySelector('[data-slot="tool-dot"]')).toBeNull()
    expect(row('s-1').querySelector('[data-slot="tool-dot"]')).not.toBeNull()
  })

  it('marks a failed step, reads an unpriced one `est. —`, and names a sub-agent’s step', () => {
    shown()
    expect(row('s-2').dataset['tone']).toBe('error')
    expect(cells('s-3')[3]).toBe('Est. —')
    expect(cells('s-4')[5]).toBe('sub-agent A · made-up step 4')
  })

  it('selects a row by click and by Up and Down', () => {
    const c = shown()
    fireEvent.click(row('s-2'))
    expect(c.selection).toEqual({ kind: 'step', id: 's-2', at: at(1), sequenceIndex: 2 })
    const grid = screen.getByRole('grid')
    fireEvent.keyDown(grid, { key: 'ArrowDown' })
    fireEvent.keyDown(grid, { key: 'ArrowDown' })
    expect(c.selection).toMatchObject({ kind: 'wait', id: 'w-1' })
    fireEvent.keyDown(grid, { key: 'ArrowUp' })
    expect(c.selection?.id).toBe('s-3')
  })

  it('shows a selection made elsewhere', () => {
    const c = shown()
    act(() => {
      c.select({ kind: 'step', id: 's-4', at: at(4), sequenceIndex: 4 }, 'river')
    })
    expect(row('s-4').getAttribute('aria-selected')).toBe('true')
  })

  it('sizes itself to the whole run, pages for the rows in view and for a selected step far down', async () => {
    const all = Array.from({ length: 2500 }, (_, i) => stepRow(i + 1, i / 100))
    const first = viewOf({ rows: all.slice(0, 1000), total: 2500, nextCursor: '1000' })
    const { client, asked } = scripted({
      pages: (req) => {
        const from = Number(req.cursor)
        return { ok: true, value: { runId: first.run.id, window: null, rows: all.slice(from, from + 1000), totalInWindow: 2500, nextCursor: from + 1000 < 2500 ? (String(from + 1000) as never) : null }, meta: META }
      },
    })
    const c = new RecordController()
    render(<StepTable client={client} view={first} controller={c} />)
    await flush()
    expect(screen.getByRole('grid').getAttribute('aria-rowcount')).toBe('2501')
    expect(asked).toHaveLength(0)
    act(() => {
      c.select({ kind: 'step', id: 's-2400', at: at(2399 / 100), sequenceIndex: 2400 }, 'river')
    })
    await flush()
    await flush()
    expect(asked.map((a) => a.cursor)).toEqual(['1000', '2000'])
    expect(row('s-2400').getAttribute('aria-selected')).toBe('true')
  })
})

const detailOf = (n: number, more: Record<string, unknown>): Step => {
  const r = stepRow(n, 1, 'Command', more)
  if (r.kind !== 'step') throw new Error('step')
  return r.step
}

describe('StepDetail', () => {
  async function shown(id: string, step: Step | null) {
    const c = new RecordController()
    const reply: Reply<Step> = step === null ? { ok: false, error: { kind: 'not-found', what: 'step', id } } : { ok: true, value: step, meta: META }
    const s = scripted({ detail: () => reply })
    render(<StepDetail client={s.client} view={view} controller={c} />)
    act(() => {
      c.select({ kind: 'step', id, at: at(1), sequenceIndex: 2 }, 'table')
    })
    await flush()
    return { c, ...s }
  }
  const panel = (): HTMLElement => screen.getByRole('region', { name: 'Step detail' })

  it('asks for nothing until something is selected', () => {
    const s = scripted({})
    render(<StepDetail client={s.client} view={view} controller={new RecordController()} />)
    expect(panel().textContent).toBe('Click a dot or select a row to inspect a step.')
    expect(s.details).toEqual([])
  })

  it('says there is nothing to inspect for a run with no steps', () => {
    const s = scripted({})
    render(<StepDetail client={s.client} view={viewOf({ rows: [] })} controller={new RecordController()} />)
    expect(panel().textContent).toBe('This run has no steps to inspect.')
  })

  it('shows a command and its output, the failing lines in red', async () => {
    const { details } = await shown('s-2', detailOf(80, { command: 'make check', isError: true, outputPreview: 'ran 7\nFAIL made-up.test\ndone', costShare: { kind: 'priced', dollars: dollars(0.2), priceTableVersion: PRICES_VERSION } }))
    expect(details).toEqual(['s-2'])
    expect(within(panel()).getByRole('heading').textContent).toBe('Step 80 · Command · 4.2s · Est. $0.20 · 12,904 tok')
    expect(within(panel()).getByText('ERROR')).toBeTruthy()
    expect(screen.getByTestId('detail-command').textContent).toBe('make check')
    const lines = [...screen.getByTestId('detail-output').querySelectorAll('[data-line]')]
    expect(lines.map((l) => [l.textContent, l.getAttribute('data-fail')])).toEqual([
      ['ran 7', null],
      ['FAIL made-up.test', 'true'],
      ['done', null],
    ])
  })

  it('shows an edit’s file, line counts and numbered diff', async () => {
    const edit = { ...detailOf(3, {}), category: 'Edit', filesTouched: ['/made-up/config.yaml'], diffStats: { added: 2, removed: 1 }, diffPreview: '--- /made-up/config.yaml\n+++ /made-up/config.yaml\n-version: 2\n+version: 3\n+routes: false' } as unknown as Step
    await shown('s-3', edit)
    expect(screen.getByTestId('detail-file').textContent).toBe('/made-up/config.yaml+2 -1')
    const lines = [...screen.getByTestId('detail-diff').querySelectorAll<HTMLElement>('[data-line]')]
    expect(lines.map((l) => [l.dataset['line'], l.textContent])).toEqual([
      ['del', '1-version: 2'],
      ['add', '1+version: 3'],
      ['add', '2+routes: false'],
    ])
  })

  it('shows the file a read opened and the query of a web step, with its lane’s badge', async () => {
    await shown('s-1', { ...detailOf(1, { filesTouched: ['/made-up/read-me.md'], outputPreview: 'hello' }), category: 'Read' } as unknown as Step)
    expect(screen.getByTestId('detail-file').textContent).toBe('/made-up/read-me.md')
    cleanup()
    await shown('s-4', { ...detailOf(4, { sessionId: 'sub-1', costShare: UNPRICED }), category: 'Web', queryOrUrl: 'made-up query' } as unknown as Step)
    expect(screen.getByTestId('detail-query').textContent).toBe('made-up query')
    expect(screen.getByTestId('detail-lane').textContent).toBe('sub-agent A')
    expect(within(panel()).getByRole('heading').textContent).toContain('· Est. — ·')
  })

  it('shows a wait’s length, when it ran and the prompt that ended it', () => {
    const c = new RecordController()
    const s = scripted({})
    render(<StepDetail client={s.client} view={view} controller={c} />)
    act(() => {
      c.select({ kind: 'wait', id: 'w-1', at: at(2.5) }, 'table')
    })
    expect(within(panel()).getByRole('heading').textContent).toBe('Wait · 1m 12s')
    expect(screen.getByTestId('detail-wait-span').textContent).toMatch(/\d\d:02:30 to Nov 20 \d\d:03:42$/)
    expect(screen.getByTestId('detail-prompt').textContent).toBe('made-up follow-up ask')
    expect(s.details).toEqual([])
  })

  it('says why when the step cannot be read', async () => {
    await shown('s-2', null)
    expect(within(panel()).getByRole('alert').textContent).toContain('not-found')
  })
})

describe('a jump to a failure', () => {
  it('puts its row in the middle, with the steps after it in sight', () => {
    const long = viewOf({ rows: Array.from({ length: 60 }, (_, i) => stepRow(i + 1, i + 1, 'Read', { isError: i + 1 === 30 })) })
    render(<StepTable client={null} view={long} controller={new RecordController()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Next failure (N)' }))
    const top = document.querySelector('[data-slot="table-viewport"]')?.scrollTop ?? 0
    const shown = (n: number): number => (n - 1) * ROW - top
    expect(shown(30)).toBeGreaterThan(VIEW / 3)
    expect(shown(30)).toBeLessThan((2 * VIEW) / 3)
  })
})

describe('the Failed only switch', () => {
  it('keeps the selected step in sight when the switch goes on, and off again', async () => {
    const many = Array.from({ length: 60 }, (_, i) => stepRow(i + 1, i + 1, 'Read', { isError: i + 1 === 1 || i + 1 === 50 }))
    const long = viewOf({ rows: many })
    const { client } = scripted({ pages: () => ({ ok: true, value: { runId: long.run.id, window: null, rows: many.filter((r) => r.kind === 'step' && r.step.isError), totalInWindow: 2, nextCursor: null }, meta: META }) })
    const c = new RecordController()
    render(<StepTable client={client} view={long} controller={c} />)
    act(() => {
      c.select({ kind: 'step', id: 's-50', at: at(50), sequenceIndex: 50 }, 'keys')
    })
    // The table checks a scroll again over the next frames; let it finish.
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await new Promise((done) => requestAnimationFrame(done))
    })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Failed only' }))
    await flush()
    expect([...document.querySelectorAll<HTMLElement>('tr[data-row-id]')].map((r) => r.dataset['rowId'])).toEqual(['s-1', 's-50'])
    // Two rows need no scrolling, so a browser puts the viewport back at its top; jsdom does not.
    const viewport = document.querySelector('[data-slot="table-viewport"]')
    if (viewport === null) throw new Error('no viewport')
    act(() => {
      viewport.scrollTop = 0
      viewport.dispatchEvent(new Event('scroll'))
    })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Failed only' }))
    await flush()
    expect(row('s-50').getAttribute('aria-selected')).toBe('true')
  })
})

describe('diffLines', () => {
  it('numbers a patch from its hunk headers, and keeps context', () => {
    expect(diffLines('*** Update File: a.ts\n@@ -10,2 +12,2 @@\n same\n-old\n+new').map((l) => [l.kind, l.no, l.text])).toEqual([
      ['meta', null, '*** Update File: a.ts'],
      ['meta', null, '@@ -10,2 +12,2 @@'],
      ['context', 12, 'same'],
      ['del', 11, 'old'],
      ['add', 13, 'new'],
    ])
  })
})
