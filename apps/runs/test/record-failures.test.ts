// The failed steps of a run: the counts, the streaks, the filter, and going from one to the next.
// Every run here is made up.

import { runId, sessionId } from 'agent-logs'
import type { Step } from 'agent-logs'
import { describe, expect, it } from 'vitest'

import { failuresOf } from '../src/reader/record-failures'
import { checkRecordStepsRequest, filterKeyOf, rowsIn, WHOLE_RUN } from '../src/reader/record-steps'
import { RecordController } from '../src/record/controller'
import { failureFrom, failurePlace, goToFailure, streakText } from '../src/record/failures'
import { RowPager } from '../src/record/row-pager'
import { at, META, ROOT, scripted, stepRow, viewOf, wait, waitRow } from './record-fixtures'

const step = (n: number, category: Step['category'], more: Record<string, unknown> = {}): Step => {
  const row = stepRow(n, n, category, more)
  if (row.kind !== 'step') throw new Error('not a step')
  return row.step
}
const run = (n: number, command: string, isError: boolean, more: Record<string, unknown> = {}): Step => step(n, 'Command', { command, isError, ...more })

describe('failuresOf', () => {
  it('counts failed steps by tool and names each with its own number', () => {
    const f = failuresOf([step(1, 'Read'), run(2, 'make check', true), step(3, 'Edit', { isError: true }), step(4, 'Web')])
    expect(f.byCategory).toEqual({ Read: 0, Command: 1, Edit: 1, Web: 0, Agent: 0, Other: 0 })
    expect(f.steps.map((s) => [s.id, s.sequenceIndex, s.streak])).toEqual([
      ['s-2', 2, null],
      ['s-3', 3, null],
    ])
  })

  it('counts a step with no result apart, neither failed nor passed', () => {
    expect(failuresOf([step(1, 'Read'), step(2, 'Command', { command: 'make', endedAt: null })])).toMatchObject({ steps: [], withoutResult: 1 })
  })

  it('joins a command’s failures in a row, over other steps between, until it passes', () => {
    const f = failuresOf([run(1, 'make check', true), step(2, 'Edit'), run(3, 'make check', true), run(4, 'make check', false), run(5, 'make check', true), run(6, 'make', true)])
    expect(f.steps.map((s) => s.streak)).toEqual([{ nth: 1, of: 2 }, { nth: 2, of: 2 }, null, null])
    expect(f.steps.map((s) => streakText(s))).toEqual(['failed 2 times', '2 of 2', null, null])
  })

  it('keeps one session’s streak out of another’s, and ends one at a run with no result', () => {
    const other = { sessionId: sessionId('sub-1') }
    expect(failuresOf([run(1, 'make', true), run(2, 'make', true, other)]).steps.map((s) => s.streak)).toEqual([null, null])
    expect(failuresOf([run(1, 'make', true), run(2, 'make', false, { endedAt: null }), run(3, 'make', true)]).steps.map((s) => s.streak)).toEqual([null, null])
  })
})

describe('the failed-only filter', () => {
  const W = wait('w-1', 2.5, 2.7)
  const rows = [stepRow(1, 1), stepRow(2, 2, 'Command', { isError: true }), waitRow(W), stepRow(3, 3, 'Read', { isError: true, sessionId: 'sub-1' })]

  it('keeps the failed steps alone, with their numbers, and still minds the sessions', () => {
    const numbers = (r: ReturnType<typeof rowsIn>): number[] => r.map((x) => (x.kind === 'step' ? x.step.sequenceIndex : 0))
    expect(numbers(rowsIn(rows, { ...WHOLE_RUN, failedOnly: true }, sessionId(ROOT)))).toEqual([2, 3])
    expect(numbers(rowsIn(rows, { window: null, sessionIds: [sessionId(ROOT)], failedOnly: true }, sessionId(ROOT)))).toEqual([2])
  })

  it('gives its cursors their own key, and refuses a value that is not true or false', () => {
    expect(filterKeyOf({ ...WHOLE_RUN, failedOnly: true })).not.toBe(filterKeyOf(WHOLE_RUN))
    expect(filterKeyOf({ ...WHOLE_RUN, failedOnly: false })).toBe(filterKeyOf(WHOLE_RUN))
    const ask = { runId: 'claude_code:run-1', window: null, sessionIds: null, cursor: null, limit: 10 }
    expect(checkRecordStepsRequest({ ...ask, failedOnly: true })).toMatchObject({ ok: true, value: { failedOnly: true } })
    expect(checkRecordStepsRequest({ ...ask, failedOnly: 'yes' })).toMatchObject({ ok: false, error: { field: 'failedOnly' } })
  })
})

describe('going from failure to failure', () => {
  // Ten steps; 2, 5 and 9 failed. The first page holds three rows.
  const all = Array.from({ length: 10 }, (_, i) => stepRow(i + 1, i + 1, 'Command', { command: `made-up ${String(i)}`, isError: [2, 5, 9].includes(i + 1) }))
  const steps = all.flatMap((r) => (r.kind === 'step' ? [r.step as Step] : []))
  const view = viewOf({ rows: all.slice(0, 3), total: 10, nextCursor: '3', failed: steps })
  const failed = view.failures.steps

  it('starts at the first or the last, stops at each end, and goes on from a step between', () => {
    expect(failureFrom(failed, null, 1)?.id).toBe('s-2')
    expect(failureFrom(failed, null, -1)?.id).toBe('s-9')
    const from = { kind: 'step', id: 's-6', at: at(6), sequenceIndex: 6 } as const
    expect([failureFrom(failed, from, -1)?.id, failureFrom(failed, from, 1)?.id]).toEqual(['s-5', 's-9'])
    expect(failureFrom(failed, { kind: 'step', id: 's-9', at: at(9), sequenceIndex: 9 }, 1)).toBeNull()
    expect(failureFrom(failed, { kind: 'wait', id: 'w', at: at(5) }, -1)?.id).toBe('s-5')
  })

  it('moves the shared selection to a step no page has brought yet', () => {
    const controller = new RecordController()
    for (const id of ['s-2', 's-5', 's-9', 's-9']) {
      goToFailure(controller, view, 1)
      expect(controller.selection?.id).toBe(id)
    }
    expect(failurePlace(failed, controller.selection)).toBe(3)
    goToFailure(controller, view, -1)
    expect(controller.selection).toMatchObject({ id: 's-5', sequenceIndex: 5 })
  })

  it('pages the failed steps alone from the reader, from the top', async () => {
    const rows = all.filter((r) => r.kind === 'step' && r.step.isError)
    const { client, asked } = scripted({ pages: () => ({ ok: true, value: { runId: runId('claude_code:run-1'), window: null, rows, totalInWindow: 3, nextCursor: null }, meta: META }) })
    const pager = new RowPager(client, view, true)
    expect([pager.total, pager.rows.length]).toEqual([3, 0])
    pager.ensure(3)
    await new Promise((done) => setTimeout(done, 0))
    pager.ensure(3)
    await new Promise((done) => setTimeout(done, 0))
    expect(pager.rows).toHaveLength(3)
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ failedOnly: true, cursor: null })
  })
})
