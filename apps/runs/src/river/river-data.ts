// The river's steps for one run, from the reader.
//
// `getRecordView` brings the first page. A run of 1,000 steps or fewer comes whole in it; a
// larger run asks `getRecordSteps` for the rest. A run of three pages or fewer pages on through
// every session, from the first page's cursor. A larger one pages its main stream first, then
// the steps of the sub-agents whose lanes are wanted, each session once. The river draws each
// page as it lands. A page the reader refuses leaves the steps already drawn and says why.
//
// A long run that groups its sub-agents by hour pages its main stream alone, whatever its size,
// and asks for a sub-agent's steps once its lane is drawn.

import type { SessionId } from 'agent-logs'
import { useEffect, useMemo, useRef, useState } from 'react'

import type { ReaderClient, RecordRow, RecordView, StepCursor } from '../reader/api'
import { byTime, riverStepsOf } from './model'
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
  /** The steps drawn: the main stream's and the loaded lanes'. */
  readonly steps: readonly ReaderStep[]
  readonly error: string | null
}

const IDLE: RiverLoad = { runId: null, status: 'idle', data: null, steps: [], error: null }

/** The steps the river can place: the main stream's, and those of the sub-agents the reply names. */
function placed(view: RecordView, steps: readonly ReaderStep[]): readonly ReaderStep[] {
  const named = new Set<string>(view.subAgents.map((a) => a.id))
  return steps.filter((s) => s.agent === null || s.agent === undefined || named.has(s.agent))
}

/** The river's data for a view and the steps it can place. */
export function riverDataOf(view: RecordView, steps: readonly ReaderStep[]): RiverData {
  const root = view.run.rootSession.id
  return {
    start: view.run.startedAt,
    end: view.run.endedAt,
    mode: view.playbackMode,
    steps,
    failures: view.failures.steps.map((f) => f.startedAt),
    limitStops: view.limitStops.stops.flatMap((s) => (s.at === null ? [] : [s.at])),
    waits: view.waits.map((w) => ({ id: w.id, startedAt: w.startedAt, endedAt: w.endedAt })),
    idleGaps: view.idleGaps.map((g) => ({ id: g.id, startedAt: g.startedAt, endedAt: g.endedAt, includesWait: g.includesWait })),
    ...(view.subAgentGroups.length === 0
      ? {}
      : { groups: view.subAgentGroups.map((g) => ({ bucketStart: g.bucketStart, startedAt: g.startedAt, subAgentIds: g.subAgentIds, subAgentCount: g.subAgentCount })) }),
    subAgents: view.subAgents.map((a) => ({
      id: a.id,
      parentId: a.parentSessionId === root ? null : a.parentSessionId,
      spawnStepId: a.spawnStepId,
      agentType: a.agentType,
      startedAt: a.startedAt,
      endedAt: a.endedAt,
      stepCount: a.stepCount,
      blocking: a.blocking,
      lane: a.lane,
    })),
  }
}

interface Pages {
  readonly runId: string | null
  readonly status: 'idle' | 'partial' | 'ready' | 'error'
  readonly rows: readonly RecordRow[]
  readonly error: string | null
}

const NO_PAGES: Pages = { runId: null, status: 'idle', rows: [], error: null }

/** True when the whole run, every session, is paged: three pages or fewer. */
export const pagesWhole = (view: RecordView): boolean => !grouping(view) && view.firstPage.totalInWindow <= PAGE_ROWS * WHOLE_RUN_PAGES

/** A long run with sub-agents may group them, and then wants only the lanes it draws. */
export const grouping = (view: RecordView): boolean => view.playbackMode === 'long' && view.subAgentGroups.length > 0

/** Pages `sessionIds` from `cursor` into `rows`, each step once, telling `put` after each page. */
async function pageInto(
  client: ReaderClient,
  view: RecordView,
  sessionIds: readonly SessionId[] | null,
  from: StepCursor | null,
  rows: RecordRow[],
  signal: AbortSignal,
  put: (status: Pages['status'], error?: string) => void,
): Promise<boolean> {
  const seen = new Set(rows.flatMap((r) => (r.kind === 'step' ? [r.step.id] : [])))
  let cursor = from
  for (;;) {
    const reply = await client.getRecordSteps({ runId: view.run.id, window: null, sessionIds, cursor, limit: PAGE_ROWS }, { signal })
    if (signal.aborted) return false
    if (!reply.ok) {
      put('error', `Could not read the rest of this run (${reply.error.kind}); the river shows the steps read so far.`)
      return false
    }
    for (const r of reply.value.rows) {
      if (r.kind !== 'step' || seen.has(r.step.id)) continue
      seen.add(r.step.id)
      rows.push(r)
    }
    cursor = reply.value.nextCursor
    if (cursor === null) return true
    put('partial')
  }
}

/** The main stream's rows, or the whole run's when it is small. */
function useStreamPages(client: ReaderClient | null, view: RecordView | null): Pages {
  const [pages, setPages] = useState<Pages>(NO_PAGES)

  useEffect(() => {
    if (view === null) {
      setPages(NO_PAGES)
      return
    }
    const runId = view.run.id
    const root = view.run.rootSession.id
    const first = view.firstPage
    const whole = pagesWhole(view)
    // Paging the main stream alone starts again from the top; the first page's steps are drawn meanwhile.
    const rows: RecordRow[] = whole ? [...first.rows] : first.rows.filter((r) => r.kind === 'step' && r.step.sessionId === root)
    const put = (status: Pages['status'], error: string | null = null): void => {
      setPages({ runId, status, rows: [...rows], error })
    }
    if (first.nextCursor === null) {
      setPages({ runId, status: 'ready', rows: first.rows, error: null })
      return
    }
    if (client === null) {
      setPages({ runId, status: 'error', rows: first.rows, error: 'The reader is not running; the river shows the first page only.' })
      return
    }
    put('partial')
    const controller = new AbortController()
    void pageInto(client, view, whole ? null : [root], whole ? first.nextCursor : null, rows, controller.signal, put).then((done) => {
      if (done) put('ready')
    })
    return () => {
      controller.abort()
    }
  }, [client, view])

  return view !== null && pages.runId === view.run.id ? pages : NO_PAGES
}

/** The rows of the wanted sub-agents of a run too big to page whole; each session is asked for once. */
function useLanePages(client: ReaderClient | null, view: RecordView | null, wanted: readonly SessionId[]): Pages {
  const held = useRef<{ view: RecordView | null; rows: RecordRow[]; loaded: Set<SessionId> }>({ view: null, rows: [], loaded: new Set() })
  const [pages, setPages] = useState<Pages>(NO_PAGES)
  const key = wanted.join(',')

  useEffect(() => {
    if (view === null) return
    if (held.current.view !== view) held.current = { view, rows: [], loaded: new Set() }
    const store = held.current
    const runId = view.run.id
    const put = (status: Pages['status'], error: string | null = null): void => {
      setPages({ runId, status, rows: [...store.rows], error })
    }
    // A first page with no cursor holds every session already.
    const missing = pagesWhole(view) || view.firstPage.nextCursor === null ? [] : wanted.filter((id) => !store.loaded.has(id))
    if (missing.length === 0 || client === null) {
      put('ready')
      return
    }
    put('partial')
    const controller = new AbortController()
    void pageInto(client, view, missing, null, store.rows, controller.signal, put).then((done) => {
      if (!done) return
      for (const id of missing) store.loaded.add(id)
      put('ready')
    })
    return () => {
      controller.abort()
    }
    // `key` stands for `wanted`, which is a new array on each render.
  }, [client, view, key])

  return view !== null && pages.runId === view.run.id ? pages : NO_PAGES
}

/** The river's steps for a view: the main stream, and the lanes of the `wanted` sub-agents. */
export function useRiverSteps(client: ReaderClient | null, view: RecordView | null, wanted: readonly SessionId[]): RiverLoad {
  const stream = useStreamPages(client, view)
  const lanes = useLanePages(client, view, wanted)

  return useMemo((): RiverLoad => {
    if (view === null) return IDLE
    if (stream.status === 'idle') return { ...IDLE, runId: view.run.id }
    const byId = new Map<string, ReaderStep>()
    const root = view.run.rootSession.id
    for (const s of riverStepsOf(stream.rows, root)) byId.set(s.id, s)
    for (const s of riverStepsOf(lanes.rows, root)) byId.set(s.id, s)
    const steps = placed(view, [...byId.values()].sort(byTime))
    const data = riverDataOf(view, steps)
    const error = stream.error ?? lanes.error
    const status = error !== null ? 'error' : stream.status === 'ready' && lanes.status === 'ready' ? 'ready' : 'partial'
    return { runId: view.run.id, status, data, steps, error }
  }, [view, stream, lanes])
}
