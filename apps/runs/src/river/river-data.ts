// The river's steps: the main stream of one run, from the reader.
//
// `getRecordView` brings the first page. A run of 1,000 steps or fewer comes whole in it; a
// larger run asks `getRecordSteps` for the rest. A run of three pages or fewer pages on through
// every session, from the first page's cursor; a larger one pages its main stream alone, since
// the river draws no sub-agent lane yet. The river draws each page as it lands. A page the reader
// refuses leaves the steps already drawn and says why.

import { useEffect, useState } from 'react'

import type { ReaderClient, RecordRow, RecordView, StepCursor } from '../reader/api'
import { riverStepsOf } from './model'
import type { ReaderStep, RiverData } from './model'

/** Rows a page asks for: the reader's default. */
export const PAGE_ROWS = 1000
/** A run of this many pages or fewer is paged whole. */
export const WHOLE_RUN_PAGES = 3

export interface RiverLoad {
  readonly runId: string | null
  /** `partial`: some pages are drawn and more are on the way. */
  readonly status: 'idle' | 'partial' | 'ready' | 'error'
  readonly data: RiverData | null
  readonly steps: readonly ReaderStep[]
  readonly error: string | null
}

const IDLE: RiverLoad = { runId: null, status: 'idle', data: null, steps: [], error: null }

/** The river's data for a view and the main-stream steps found so far. */
export function riverDataOf(view: RecordView, steps: readonly ReaderStep[]): RiverData {
  return {
    start: view.run.startedAt,
    end: view.run.endedAt,
    mode: view.playbackMode,
    steps,
    waits: view.waits.map((w) => ({ id: w.id, startedAt: w.startedAt, endedAt: w.endedAt })),
    idleGaps: view.idleGaps.map((g) => ({ id: g.id, startedAt: g.startedAt, endedAt: g.endedAt, includesWait: g.includesWait })),
  }
}

/** The main stream's steps for a view, paging the reader for any the first page left out. */
export function useRiverSteps(client: ReaderClient | null, view: RecordView | null): RiverLoad {
  const [load, setLoad] = useState<RiverLoad>(IDLE)

  useEffect(() => {
    if (view === null) {
      setLoad(IDLE)
      return
    }
    const runId = view.run.id
    const root = view.run.rootSession.id
    const first = view.firstPage
    const put = (rows: readonly RecordRow[], status: RiverLoad['status'], error: string | null = null): void => {
      const steps = riverStepsOf(rows, root)
      setLoad({ runId, status, data: riverDataOf(view, steps), steps, error })
    }
    if (first.nextCursor === null) {
      put(first.rows, 'ready')
      return
    }
    if (client === null) {
      put(first.rows, 'error', 'The reader is not running; the river shows the first page only.')
      return
    }
    const whole = first.totalInWindow <= PAGE_ROWS * WHOLE_RUN_PAGES
    put(first.rows, 'partial')
    const controller = new AbortController()
    void (async () => {
      // Paging the main stream alone starts again from the top; the first page's root steps are drawn meanwhile.
      const rows: RecordRow[] = whole ? [...first.rows] : first.rows.filter((r) => r.kind === 'step' && r.step.sessionId === root)
      const seen = new Set(rows.flatMap((r) => (r.kind === 'step' ? [r.step.id] : [])))
      let cursor: StepCursor | null = whole ? first.nextCursor : null
      for (;;) {
        const reply = await client.getRecordSteps({ runId, window: null, sessionIds: whole ? null : [root], cursor, limit: PAGE_ROWS }, { signal: controller.signal })
        if (controller.signal.aborted) return
        if (!reply.ok) {
          put(rows, 'error', `Could not read the rest of this run (${reply.error.kind}); the river shows the steps read so far.`)
          return
        }
        for (const r of reply.value.rows) {
          if (r.kind !== 'step' || seen.has(r.step.id)) continue
          seen.add(r.step.id)
          rows.push(r)
        }
        cursor = reply.value.nextCursor
        put(rows, cursor === null ? 'ready' : 'partial')
        if (cursor === null) return
      }
    })()
    return () => {
      controller.abort()
    }
  }, [client, view])

  return view !== null && load.runId === view.run.id ? load : view === null ? IDLE : { ...IDLE, runId: view.run.id }
}
