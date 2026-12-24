// The step table's rows, paged from the reader as they are wanted. Every run here is made up.

import { describe, expect, it } from 'vitest'

import { RowPager, rowIndexOf } from '../src/record/row-pager'
import { at, META, scripted, stepRow, viewOf, wait, waitRow } from './record-fixtures'

const W = wait('w-1', 2.5, 2.75)
/** Ten steps, a minute apart, and a wait after the third. */
const ALL = [stepRow(1, 0), stepRow(2, 1), stepRow(3, 2), waitRow(W), stepRow(4, 3), stepRow(5, 4), stepRow(6, 5), stepRow(7, 6), stepRow(8, 7), stepRow(9, 8), stepRow(10, 9)]

/** Pages of three rows after a first page of three. */
function made(fail = false) {
  const view = viewOf({ rows: ALL.slice(0, 3), total: ALL.length, nextCursor: '3', waits: [W] })
  const s = scripted({
    pages: (req) => {
      if (fail) return { ok: false, error: { kind: 'stale-cursor', runId: view.run.id } }
      const from = Number(req.cursor)
      const rows = ALL.slice(from, from + 3)
      return { ok: true, value: { runId: view.run.id, window: null, rows, totalInWindow: ALL.length, nextCursor: from + 3 < ALL.length ? (String(from + 3) as never) : null }, meta: META }
    },
  })
  return { view, ...s, pager: new RowPager(s.client, view) }
}

const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 0))

describe('RowPager', () => {
  it('starts with the first page, sized to the whole run, and asks for nothing', () => {
    const { pager, asked } = made()
    expect(pager.total).toBe(11)
    expect(pager.rows).toHaveLength(3)
    expect(asked).toHaveLength(0)
  })

  it('pages on until the rows wanted are in, one ask at a time, every session', async () => {
    const { pager, asked } = made()
    let told = 0
    pager.subscribe(() => (told += 1))
    pager.ensure(5)
    pager.ensure(8)
    await settle()
    expect(pager.rows).toHaveLength(9)
    expect(asked.map((a) => a.cursor)).toEqual(['3', '6'])
    // The most the reader gives at once: each page that lands redoes work over every row.
    expect(asked[0]).toMatchObject({ sessionIds: null, window: null, limit: 5000 })
    expect(told).toBe(2)
    pager.ensure(100)
    await settle()
    expect(pager.rows).toHaveLength(11)
  })

  it('pages on until a time is passed, to find a wait', async () => {
    const { pager } = made()
    pager.ensureThrough(at(3.5))
    await settle()
    expect(pager.rows).toHaveLength(6)
  })

  it('keeps the rows it has and says why when a page fails, and does not ask again', async () => {
    const { pager, asked } = made(true)
    pager.ensure(8)
    await settle()
    pager.ensure(9)
    await settle()
    expect(pager.rows).toHaveLength(3)
    expect(pager.error).toContain('stale-cursor')
    expect(asked).toHaveLength(1)
  })

  it('stops asking once destroyed', async () => {
    const { pager, asked } = made()
    pager.ensure(11)
    pager.destroy()
    await settle()
    expect(asked).toHaveLength(1)
    expect(pager.rows).toHaveLength(3)
  })
})

describe('rowIndexOf', () => {
  it('finds a step’s row from its number and the waits before it, loaded or not', () => {
    const rows = ALL.slice(0, 3)
    expect(rowIndexOf({ kind: 'step', id: 's-2', at: at(1), sequenceIndex: 2 }, [W], rows)).toBe(1)
    expect(rowIndexOf({ kind: 'step', id: 's-9', at: at(8), sequenceIndex: 9 }, [W], rows)).toBe(9)
  })

  it('finds a wait among the loaded rows, and nothing until it is loaded', () => {
    expect(rowIndexOf({ kind: 'wait', id: 'w-1', at: at(2.5) }, [W], ALL)).toBe(3)
    expect(rowIndexOf({ kind: 'wait', id: 'w-1', at: at(2.5) }, [W], ALL.slice(0, 3))).toBeNull()
  })
})
