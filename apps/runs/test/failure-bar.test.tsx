// @vitest-environment jsdom
// The failed steps on the page: the strip's cell, the table's bar and switch, the keys and the
// words for a command that keeps failing. Every run here is made up.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { Step } from 'agent-logs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { StatStrip } from '../src/components/StatStrip'
import type { RecordRow, RecordView } from '../src/reader/api'
import { RecordController } from '../src/record/controller'
import { useFailureKeys } from '../src/record/failures'
import { StepDetail } from '../src/record/step-detail'
import { StepTable } from '../src/record/step-table'
import { riverLegend } from '../src/river/river'
import { troubleItems } from '../src/routes/record-screen'
import { at, META, scripted, stepRow, viewOf } from './record-fixtures'

beforeEach(() => {
  Element.prototype.scrollIntoView = () => undefined
  Element.prototype.scrollTo = () => undefined
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400)
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(820)
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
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

/** Six steps: 2, 3 and 5 failed, 2 and 3 with the same command. */
const ROWS: readonly RecordRow[] = [
  stepRow(1, 1),
  stepRow(2, 2, 'Command', { command: 'make check', isError: true }),
  stepRow(3, 3, 'Command', { command: 'make check', isError: true }),
  stepRow(4, 4),
  stepRow(5, 5, 'Edit', { isError: true, diffStats: { added: 1, removed: 0 } }),
  stepRow(6, 6),
]
const VIEW = viewOf({ rows: ROWS })
const CLEAN = viewOf({ rows: [stepRow(1, 1)] })
const failedPages = () => scripted({ pages: () => ({ ok: true, value: { runId: VIEW.run.id, window: null, rows: ROWS.filter((r) => r.kind === 'step' && r.step.isError), totalInWindow: 3, nextCursor: null }, meta: META }) })
const rowIds = (): (string | undefined)[] => [...document.querySelectorAll<HTMLElement>('tr[data-row-id]')].map((r) => r.dataset['rowId'])

describe('the strip', () => {
  it('counts the failures by tool, and goes to the first when pressed', () => {
    const onFirst = vi.fn()
    render(<StatStrip layout="spaced" items={troubleItems(VIEW, onFirst)} />)
    const cell = screen.getByRole('button', { name: 'Failed: 3 failed' })
    fireEvent.click(cell)
    expect(onFirst).toHaveBeenCalledOnce()
    expect(troubleItems(VIEW, onFirst)[0]?.secondary).toBe('2 Command · 1 Edit')
  })

  it('adds nothing for a run with no failure', () => {
    expect(troubleItems(CLEAN, () => undefined)).toEqual([])
  })

  it('reads — and not 0 when the log holds no result at all', () => {
    const none = viewOf({ rows: [stepRow(1, 1, 'Read', { endedAt: null })] })
    expect(troubleItems(none, () => undefined)).toMatchObject([{ label: 'Failed', value: '—', status: 'unavailable' }])
  })

  it('counts limit stops, and says when the log may hold more', () => {
    const view = { ...CLEAN, limitStops: { stops: [{ sessionId: CLEAN.run.rootSession.id, at: null, kind: 'rate_limit' }], unknown: 'made-up reason' } } as RecordView
    expect(troubleItems(view, () => undefined)).toEqual([{ label: 'Limit stops', value: '1', unavailableReason: 'there may be more: made-up reason' }])
  })

  it('reads — for limit stops when the log cannot say, never nothing', () => {
    const view = { ...CLEAN, limitStops: { stops: [], unknown: 'made-up reason' } } as RecordView
    expect(troubleItems(view, () => undefined)).toEqual([{ label: 'Limit stops', value: '—', status: 'unavailable', unavailableReason: 'made-up reason' }])
  })
})

describe('the bar over the table', () => {
  it('is not there for a run with no failure', () => {
    render(<StepTable client={null} view={CLEAN} controller={new RecordController()} />)
    expect(screen.queryByTestId('failure-bar')).toBeNull()
  })

  it('says how many of how many, and steps through them by button to each end', () => {
    const c = new RecordController()
    render(<StepTable client={null} view={VIEW} controller={c} />)
    expect(screen.getByTestId('failure-count').textContent).toBe('3 of 6 steps failed')
    const next = screen.getByRole('button', { name: 'Next failure (N)' })
    for (const id of ['s-2', 's-3', 's-5']) {
      fireEvent.click(next)
      expect(c.selection?.id).toBe(id)
    }
    expect(screen.getByTestId('failure-place').textContent).toBe('3 of 3')
    expect(next).toHaveProperty('disabled', true)
    fireEvent.click(screen.getByRole('button', { name: 'Previous failure (P)' }))
    expect(c.selection?.id).toBe('s-3')
  })

  it('lists the failed steps alone with their own numbers, keeps the selection, and goes back', async () => {
    const c = new RecordController()
    const { client } = failedPages()
    render(<StepTable client={client} view={VIEW} controller={c} />)
    act(() => {
      c.select({ kind: 'step', id: 's-5', at: at(5), sequenceIndex: 5 }, 'river')
    })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Failed only' }))
    await flush()
    expect(rowIds()).toEqual(['s-2', 's-3', 's-5'])
    expect(document.querySelector('tr[data-row-id="s-5"]')?.getAttribute('aria-selected')).toBe('true')
    expect(document.querySelector('tr[data-row-id="s-5"] td')?.textContent).toBe('5')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Failed only' }))
    await flush()
    expect(rowIds()).toHaveLength(6)
  })

  it('says on each row where it stands in a command’s failures in a row', () => {
    render(<StepTable client={null} view={VIEW} controller={new RecordController()} />)
    expect(screen.getAllByTestId('streak').map((e) => e.textContent)).toEqual(['failed 2 times · ', '2 of 2 · '])
  })

  it('marks a failed row by a named shape, selected or not', () => {
    const c = new RecordController()
    render(<StepTable client={null} view={VIEW} controller={c} />)
    const marked = (): (string | undefined)[] => screen.getAllByRole('img', { name: 'failed', hidden: true }).map((m) => m.closest('tr')?.dataset['rowId'])
    expect(marked()).toEqual(['s-2', 's-3', 's-5'])
    act(() => {
      c.select({ kind: 'step', id: 's-3', at: at(3), sequenceIndex: 3 }, 'table')
    })
    expect(marked()).toEqual(['s-2', 's-3', 's-5'])
  })
})

describe('the detail', () => {
  async function shown(id: string, n: number, more: Record<string, unknown>) {
    const row = stepRow(n, n, 'Command', { command: 'make check', ...more })
    if (row.kind !== 'step') throw new Error('step')
    const c = new RecordController()
    const { client } = scripted({ detail: () => ({ ok: true, value: row.step as Step, meta: META }) })
    render(<StepDetail client={client} view={VIEW} controller={c} />)
    act(() => {
      c.select({ kind: 'step', id, at: at(n), sequenceIndex: n }, 'table')
    })
    await flush()
  }

  it('says which of the command’s failures in a row this is', async () => {
    await shown('s-3', 3, { isError: true })
    expect(screen.getByTestId('detail-streak').textContent).toBe('this command failed 2 times in a row; this is 2 of 2')
  })

  it('marks no line of a step that passed, whatever its words', async () => {
    await shown('s-1', 1, { isError: false, outputPreview: '0 errors\nno test FAILED' })
    expect(document.querySelectorAll('[data-fail]')).toHaveLength(0)
  })
})

describe('the keys', () => {
  function Keys({ controller }: { readonly controller: RecordController }) {
    useFailureKeys(controller, VIEW)
    return <input aria-label="text" />
  }

  it('go on with N and back with P', () => {
    const c = new RecordController()
    render(<Keys controller={c} />)
    fireEvent.keyDown(document.body, { key: 'n' })
    fireEvent.keyDown(document.body, { key: 'n' })
    expect(c.selection?.id).toBe('s-3')
    fireEvent.keyDown(document.body, { key: 'p' })
    expect(c.selection?.id).toBe('s-2')
  })

  it('stay letters in a text field, under a dialog, and with Ctrl', () => {
    const c = new RecordController()
    render(<Keys controller={c} />)
    fireEvent.keyDown(screen.getByLabelText('text'), { key: 'n' })
    fireEvent.keyDown(document.body, { key: 'n', ctrlKey: true })
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.append(dialog)
    fireEvent.keyDown(document.body, { key: 'n' })
    dialog.remove()
    expect(c.selection).toBeNull()
  })
})

describe('the river’s legend', () => {
  it('names failures and limit stops only where the run has some', () => {
    const labels = (d: Parameters<typeof riverLegend>[0]): string[] => riverLegend(d).map((i) => i.label)
    expect(labels(null)).not.toContain('Failed')
    expect(labels({ failures: [1], limitStops: [1] }).slice(-2)).toEqual(['Failed', 'Limit stop'])
  })
})
