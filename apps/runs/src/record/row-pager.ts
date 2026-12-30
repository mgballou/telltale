// The step table's rows: every step and wait of a run, in time order, paged from the reader as
// they are wanted. A cursor only goes forward, so wanting a row far down pages up to it; the
// reader answers a page in about a millisecond.

import type { Wait } from 'agent-logs'

import type { ReaderClient, RecordRow, RecordView, StepCursor } from '../reader/api'
import type { Selection } from './controller'

/** The most the reader gives at once: each page that lands redoes work over every row. */
const PAGE_ROWS = 5000

const startOf = (row: RecordRow): number => (row.kind === 'step' ? row.step.startedAt : row.wait.startedAt)

export class RowPager {
  rows: readonly RecordRow[]
  readonly total: number
  error: string | null = null
  /** Goes up with each change, for React to read. */
  version = 0

  private cursor: StepCursor | null
  /** The failed steps alone start with no page: the first ask has no cursor. */
  private started: boolean
  private wanted = 0
  private through = Number.NEGATIVE_INFINITY
  private busy = false
  private readonly abort = new AbortController()
  private readonly listeners = new Set<() => void>()

  constructor(
    private readonly client: ReaderClient | null,
    private readonly view: RecordView,
    readonly failedOnly = false,
  ) {
    this.started = !failedOnly
    this.rows = failedOnly ? [] : view.firstPage.rows
    this.total = failedOnly ? view.failures.steps.length : view.firstPage.totalInWindow
    this.cursor = failedOnly ? null : view.firstPage.nextCursor
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Pages until `count` rows are in. */
  ensure(count: number): void {
    this.wanted = Math.max(this.wanted, count)
    void this.load()
  }

  /** Pages until a row that starts after `time` is in. */
  ensureThrough(time: number): void {
    this.through = Math.max(this.through, time)
    void this.load()
  }

  destroy(): void {
    this.abort.abort()
    this.listeners.clear()
  }

  /** A method, so a check after an await reads the signal again. */
  private destroyed(): boolean {
    return this.abort.signal.aborted
  }

  private needsMore(): boolean {
    if (this.error !== null || (this.started && this.cursor === null)) return false
    const last = this.rows.at(-1)
    return this.rows.length < this.wanted || last === undefined || startOf(last) <= this.through
  }

  private async load(): Promise<void> {
    if (this.busy || this.client === null) return
    this.busy = true
    const { signal } = this.abort
    while (this.needsMore() && !this.destroyed()) {
      const reply = await this.client.getRecordSteps({ runId: this.view.run.id, window: null, sessionIds: null, cursor: this.cursor, limit: PAGE_ROWS, ...(this.failedOnly ? { failedOnly: true } : {}) }, { signal })
      if (this.destroyed()) break
      this.started = true
      if (reply.ok) {
        this.rows = [...this.rows, ...reply.value.rows]
        this.cursor = reply.value.nextCursor
      } else {
        this.error = `Could not read the rest of this run (${reply.error.kind}).`
      }
      this.version += 1
      for (const listener of [...this.listeners]) listener()
    }
    this.busy = false
  }
}

/**
 * The selection's row. A step's number counts every step before it, so with the waits that start
 * before it that is its row, loaded or not. A wait's row is known once it is loaded.
 */
export function rowIndexOf(selection: Selection, waits: readonly Wait[], rows: readonly RecordRow[]): number | null {
  if (selection.kind === 'step') return selection.sequenceIndex - 1 + waits.filter((w) => w.startedAt < selection.at).length
  const index = rows.findIndex((r) => r.kind === 'wait' && r.wait.id === selection.id)
  return index < 0 ? null : index
}
