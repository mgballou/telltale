// A plain readout of `getRecordView` on `#/readouts`, for `app-check record-api`, until
// the record page sends the call itself.
//
// "rows" asks `getIndexView` for every run and marks `runs:record-rows` with what a check needs
// to pick runs and to compare: id, root file path, wall time (`app-check record` picks a long
// run by it), and
// the index row's counts. The path stays
// in the page for the check to stat; a check prints numbers only.
// "open" sends `getRecordView` for the typed run id `times` times and marks each reply as
// `runs:record-reply` with the reader's own time, the page's time, the reply's size as JSON
// and its counts. `record-progress` events and `records-held` notes land as the scan readout's
// `runs:reader-event` and `runs:reader-note` marks.
// "steps" pages the open run with `getRecordSteps`, whole, for its first hour, or for
// its main stream, at the typed limit, and marks each page as `runs:record-steps-page`.
// "detail" asks `getStepDetail` for `times` steps spread through the run last paged whole,
// without opening it again, and marks each as `runs:record-detail`. "refusals" sends the requests the reader must refuse and marks what
// came back as `runs:record-refused`. "keep cursor" and "old cursor" ask for a page with a
// cursor made earlier, so a check can change the file between them. Every mark holds counts,
// times, sizes, kinds and ids: never a summary, command or output.

import type { RunId, StepId } from 'agent-logs'
import { instant, runId } from 'agent-logs'
import { useRef, useState } from 'react'

import type { DateRangeValue, IndexRow, RecordRow, RecordView, Reply, StepCursor } from './reader/api'
import type { StartedReader } from './reader/start-reader'

const BUTTON = 'rounded-[var(--rx-radius-md)] border border-[var(--rx-border)] px-2 py-0.5 text-[var(--rx-fg)]'
const FIELD = 'rounded-[var(--rx-radius-md)] border border-[var(--rx-border)] bg-transparent px-1 text-[var(--rx-fg)]'

/** The index row's figures a record must match. */
const figuresOf = (r: IndexRow) => ({
  steps: r.stepCount,
  subAgents: r.subAgentCount,
  turns: r.turnCount,
  waits: r.waitCount,
  tokens: r.tokensTotal,
  cost: r.costEstimate,
})

function countsOf(v: RecordView) {
  return {
    runId: v.run.id,
    projectId: v.project.id,
    figures: { steps: v.run.stepCount, subAgents: v.run.subAgentCount, turns: v.run.turnCount, waits: v.run.waitCount, tokens: v.run.tokensTotal, cost: v.run.costEstimate },
    runWallMs: Number(v.run.wallDuration),
    subAgentCount: v.subAgents.length,
    hourGroups: v.subAgentGroups.length,
    waits: v.waits.length,
    idleGaps: v.idleGaps.length,
    turns: v.turns.length,
    firstPageRows: v.firstPage.rows.length,
    totalRows: v.firstPage.totalInWindow,
    playbackMode: v.playbackMode,
  }
}

const countRows = (rows: readonly RecordRow[]) => ({ rows: rows.length, steps: rows.filter((x) => x.kind === 'step').length, waits: rows.filter((x) => x.kind === 'wait').length })

export function RecordReadout({ reader }: { readonly reader: StartedReader | null }) {
  const [run, setRun] = useState('')
  const [times, setTimes] = useState('1')
  const [limit, setLimit] = useState('1000')
  const [mode, setMode] = useState('whole')
  const [other, setOther] = useState('')
  const [kept, setKept] = useState<StepCursor | null>(null)
  /** The step ids of the run paged whole last, so "detail" asks for them without opening it again. */
  const paged = useRef<{ readonly runId: RunId; readonly ids: readonly StepId[] } | null>(null)
  const [said, setSaid] = useState('')

  if (reader === null) return null

  const rows = async (): Promise<void> => {
    const reply = await reader.client.getIndexView({
      range: 'all',
      brush: null,
      asOf: instant(Date.now()),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      hiddenSourceLabels: [],
      filters: [],
    })
    if (!reply.ok) {
      setSaid(`rows: ${reply.error.kind}`)
      return
    }
    const list = reply.value.projectGalaxies.flatMap((g) => g.runs.map(({ row }) => ({ runId: row.runId, title: row.title, path: row.rootFilePath, projectId: row.projectId, wallMs: Number(row.wallDuration), ...figuresOf(row) })))
    performance.mark('runs:record-rows', { detail: { rows: list } })
    setSaid(`rows: ${String(list.length)}`)
  }

  const open = async (): Promise<void> => {
    const count = Math.max(1, Math.min(100, Number(times) || 1))
    let id
    try {
      id = runId(run.trim())
    } catch {
      setSaid('open: not a run id')
      return
    }
    for (let i = 0; i < count; i += 1) {
      const t0 = performance.now()
      const reply: Reply<RecordView> = await reader.client.getRecordView({ runId: id })
      const wallMs = performance.now() - t0
      const detail = reply.ok
        ? { i, ok: true, elapsed: reply.meta.elapsed, wallMs, bytes: JSON.stringify(reply.value).length, ...countsOf(reply.value) }
        : { i, ok: false, error: reply.error, wallMs }
      performance.mark('runs:record-reply', { detail })
      setSaid(reply.ok ? `open: ${String(reply.value.run.stepCount)} steps` : `open: ${reply.error.kind}`)
    }
  }

  const idOf = (text: string): RunId | null => {
    try {
      return runId(text.trim())
    } catch {
      return null
    }
  }

  /** Pages the run for the chosen scope; returns every row, or null after marking a failure. */
  const pages = async (id: RunId, scope: string, size: number): Promise<RecordRow[] | null> => {
    const view = await reader.client.getRecordView({ runId: id })
    if (!view.ok) {
      performance.mark('runs:record-steps-page', { detail: { scope, i: 0, ok: false, error: { kind: view.error.kind } } })
      return null
    }
    const start = Number(view.value.run.startedAt)
    const window: DateRangeValue | null = scope === 'hour' ? { start: instant(start), end: instant(start + 3_600_000) } : null
    const sessionIds = scope === 'main' ? [view.value.run.rootSession.id] : null
    const all: RecordRow[] = []
    let cursor: StepCursor | null = null
    for (let i = 0; ; i += 1) {
      const t0 = performance.now()
      const reply = await reader.client.getRecordSteps({ runId: id, window, sessionIds, cursor, limit: size })
      const wallMs = performance.now() - t0
      if (!reply.ok) {
        performance.mark('runs:record-steps-page', { detail: { scope, i, ok: false, wallMs, error: { kind: reply.error.kind, field: 'field' in reply.error ? reply.error.field : null } } })
        return null
      }
      all.push(...reply.value.rows)
      cursor = reply.value.nextCursor
      performance.mark('runs:record-steps-page', {
        detail: { scope, i, ok: true, elapsed: reply.meta.elapsed, wallMs, bytes: JSON.stringify(reply.value).length, total: reply.value.totalInWindow, last: cursor === null, ...countRows(reply.value.rows) },
      })
      if (cursor === null) {
        if (scope === 'whole') paged.current = { runId: id, ids: all.flatMap((x): StepId[] => (x.kind === 'step' ? [x.step.id] : [])) }
        return all
      }
    }
  }

  const steps = async (): Promise<void> => {
    const id = idOf(run)
    if (id === null) {
      setSaid('steps: not a run id')
      return
    }
    const rows = await pages(id, mode, Number(limit))
    setSaid(rows === null ? 'steps: refused' : `steps: ${String(rows.length)} rows`)
  }

  const detail = async (): Promise<void> => {
    const id = idOf(run)
    if (id === null) {
      setSaid('detail: not a run id')
      return
    }
    // The steps come from the last whole paging of this run: "steps" must run first.
    const ids = paged.current?.runId === id ? paged.current.ids : []
    if (ids.length === 0) {
      setSaid('detail: page the run whole first')
      return
    }
    const count = Math.max(1, Math.min(100, Number(times) || 1))
    for (let i = 0; i < count && ids.length > 0; i += 1) {
      const stepId = ids[Math.floor(((i + 0.5) * ids.length) / count)] ?? ids[0]
      if (stepId === undefined) break
      const t0 = performance.now()
      const reply = await reader.client.getStepDetail({ runId: id, stepId })
      const wallMs = performance.now() - t0
      performance.mark('runs:record-detail', {
        detail: reply.ok
          ? {
              i,
              ok: true,
              elapsed: reply.meta.elapsed,
              wallMs,
              bytes: JSON.stringify(reply.value).length,
              category: reply.value.category,
              outputChars: reply.value.outputPreview?.length ?? 0,
              diffChars: reply.value.category === 'Edit' ? (reply.value.diffPreview?.length ?? 0) : 0,
            }
          : { i, ok: false, wallMs, error: { kind: reply.error.kind } },
      })
    }
    setSaid(`detail: ${String(count)}`)
  }

  const refusals = async (): Promise<void> => {
    const id = idOf(run)
    const elsewhere = idOf(other)
    if (id === null || elsewhere === null) {
      setSaid('refusals: two run ids needed')
      return
    }
    const mark = (what: string, reply: Reply<unknown>): void => {
      const error = reply.ok ? null : { kind: reply.error.kind, field: 'field' in reply.error ? reply.error.field : null, what: 'what' in reply.error ? reply.error.what : null }
      performance.mark('runs:record-refused', { detail: { what, ok: reply.ok, error } })
    }
    for (const size of [0, 5001]) mark(`limit ${String(size)}`, await reader.client.getRecordSteps({ runId: id, window: null, sessionIds: null, cursor: null, limit: size }))
    const theirs = await pages(elsewhere, 'whole', 5000)
    const step = theirs?.find((x) => x.kind === 'step')
    if (step?.kind === 'step') mark('a step of another run', await reader.client.getStepDetail({ runId: id, stepId: step.step.id }))
    setSaid('refusals: sent')
  }

  const keepCursor = async (): Promise<void> => {
    const id = idOf(run)
    if (id === null) return
    const reply = await reader.client.getRecordSteps({ runId: id, window: null, sessionIds: null, cursor: null, limit: 1 })
    setKept(reply.ok ? reply.value.nextCursor : null)
    performance.mark('runs:record-cursor', { detail: { kept: reply.ok && reply.value.nextCursor !== null } })
  }

  const oldCursor = async (): Promise<void> => {
    const id = idOf(run)
    if (id === null || kept === null) return
    const reply = await reader.client.getRecordSteps({ runId: id, window: null, sessionIds: null, cursor: kept, limit: 1 })
    performance.mark('runs:record-refused', { detail: { what: 'a cursor made before the file changed', ok: reply.ok, error: reply.ok ? null : { kind: reply.error.kind } } })
  }

  return (
    <div className="mt-3 space-y-1" data-testid="record-readout">
      <div className="flex flex-wrap gap-2 pt-1">
        <input data-testid="record-run" className={FIELD} placeholder="run id" value={run} onChange={(e) => { setRun(e.target.value) }} />
        <input data-testid="record-times" className={FIELD} placeholder="times" value={times} onChange={(e) => { setTimes(e.target.value) }} />
        <button type="button" data-testid="record-rows" className={BUTTON} onClick={() => { void rows() }}>
          rows
        </button>
        <button type="button" data-testid="record-open" className={BUTTON} onClick={() => { void open() }}>
          getRecordView
        </button>
        <input data-testid="record-limit" className={FIELD} placeholder="limit" value={limit} onChange={(e) => { setLimit(e.target.value) }} />
        <input data-testid="record-scope" className={FIELD} placeholder="whole | hour | main" value={mode} onChange={(e) => { setMode(e.target.value) }} />
        <input data-testid="record-other" className={FIELD} placeholder="another run id" value={other} onChange={(e) => { setOther(e.target.value) }} />
        <button type="button" data-testid="record-steps" className={BUTTON} onClick={() => { void steps() }}>
          getRecordSteps
        </button>
        <button type="button" data-testid="record-detail" className={BUTTON} onClick={() => { void detail() }}>
          getStepDetail
        </button>
        <button type="button" data-testid="record-refusals" className={BUTTON} onClick={() => { void refusals() }}>
          refusals
        </button>
        <button type="button" data-testid="record-keep-cursor" className={BUTTON} onClick={() => { void keepCursor() }}>
          keep cursor
        </button>
        <button type="button" data-testid="record-old-cursor" className={BUTTON} onClick={() => { void oldCursor() }}>
          old cursor
        </button>
      </div>
      {said !== '' ? <div data-testid="record-said">{said}</div> : null}
    </div>
  )
}
