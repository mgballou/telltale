// A plain readout of `getCompareView` on `#/readouts`, for `app-check compare-api`, until the
// Compare screen sends the call itself. The window under study is the last N local days that
// end with the newest indexed run, so the periods hold runs whatever the date is; the baseline
// is left `null`, for the reader to fill. Each reply is marked as `runs:compare-reply` with the
// reader's own time, the page's time, the reply's size as JSON and its counts, and with the
// counts `getIndexView`'s rows give for the same periods. No id, title or label is marked.

import { instant, projectId } from 'agent-logs'
import { useState } from 'react'

import type { CompareView, CompareViewRequest, DateRangeValue, IndexRow, Reply } from './reader/api'
import { localDays, nextDayStart } from './reader/index-view'
import type { StartedReader } from './reader/start-reader'

const BUTTON = 'rounded-[var(--rx-radius-md)] border border-[var(--rx-border)] px-2 py-0.5 text-[var(--rx-fg)]'
const FIELD = 'rounded-[var(--rx-radius-md)] border border-[var(--rx-border)] bg-transparent px-1 text-[var(--rx-fg)]'
const DAY = 86_400_000

/** The last `count` local days ending with the day of `latest`. */
function lastDays(timeZone: string, latest: number, count: number): DateRangeValue {
  const today = localDays(timeZone, latest, latest + 1)[0] ?? latest
  const end = nextDayStart(timeZone, today)
  const days = localDays(timeZone, today - (count + 2) * DAY, end)
  return { start: instant(days[days.length - count] ?? today), end: instant(end) }
}

/** The label with the most of these rows. */
function busiestOf(rows: readonly IndexRow[]): string {
  const counts = new Map<string, number>()
  for (const r of rows) counts.set(r.sourceLabel, (counts.get(r.sourceLabel) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''
}

const within = (rows: readonly IndexRow[], p: DateRangeValue): number => rows.filter((r) => r.startedAt >= p.start && r.startedAt < p.end).length

/** The reply's counts beside the same counts from the Index's rows. No figure from a run. */
function countsOf(view: CompareView, rows: readonly IndexRow[], timeZone: string) {
  const text = JSON.stringify(view)
  return {
    bytes: new TextEncoder().encode(text).length,
    periodARuns: view.periodARuns.length,
    periodBRuns: view.periodBRuns.length,
    summaryARuns: view.summaryA.runCount,
    summaryBRuns: view.summaryB.runCount,
    indexARuns: within(rows, view.periodA),
    indexBRuns: within(rows, view.periodB),
    daysA: localDays(timeZone, view.periodA.start, view.periodA.end).length,
    daysB: localDays(timeZone, view.periodB.start, view.periodB.end).length,
    adjacent: view.periodA.end === view.periodB.start,
    sparkDays: view.metrics[0]?.dailySparkline.length ?? 0,
    projects: view.projects.length,
    scopeProject: view.scopeProject !== null,
    metrics: view.metrics.map((m) => m.key),
    changesMeasured: view.metrics.filter((m) => m.deltaPercent !== null).length,
    families: view.modelMixB.length,
    toolCategories: view.toolMixB.length,
    logPath: text.includes('.jsonl') || text.includes('rootFilePath'),
  }
}

export function CompareReadout({ reader }: { readonly reader: StartedReader | null }) {
  const [scope, setScope] = useState('all')
  const [days, setDays] = useState('7')
  const [hide, setHide] = useState('')
  const [bad, setBad] = useState('')
  const [times, setTimes] = useState('1')
  const [said, setSaid] = useState('')

  if (reader === null) return null

  const mark = (detail: Record<string, unknown>): void => {
    performance.mark('runs:compare-reply', { detail })
  }

  const run = async (): Promise<void> => {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const asOf = Date.now()
    const index = await reader.client.getIndexView({ range: 'all', brush: null, asOf: instant(asOf), timeZone, hiddenSourceLabels: [], filters: [] })
    if (!index.ok) {
      mark({ ok: false, error: index.error })
      return
    }
    // Galaxies come with the most runs first, so the first is the largest project.
    const largest = index.value.projectGalaxies[0]
    const chosen = scope === 'largest' ? largest?.project.id : undefined
    const all = index.value.projectGalaxies.flatMap((g) => g.runs.map((r) => r.row))
    const scoped = chosen === undefined ? all : all.filter((r) => r.projectId === chosen)
    const latest = scoped.reduce((n, r) => Math.max(n, r.startedAt), 0)
    const periodB = lastDays(timeZone, latest, Math.max(1, Math.min(366, Number(days) || 7)))
    const hidden = hide === 'busiest' ? [busiestOf(scoped.filter((r) => r.startedAt >= periodB.start))] : []
    const rows = scoped.filter((r) => !hidden.includes(r.sourceLabel))
    const request: Omit<CompareViewRequest, 'asOf'> = {
      scope: chosen ?? 'all',
      periodA: null,
      periodB,
      timeZone,
      hiddenSourceLabels: hidden,
      filters: [],
    }
    const broken: Record<string, Partial<CompareViewRequest>> = {
      'unknown-scope': { scope: projectId('no-such-project') },
      backwards: { periodA: { start: periodB.end, end: periodB.start } },
      'too-long': { periodB: { start: instant(periodB.end - 400 * DAY), end: periodB.end } },
    }
    const count = Math.max(1, Math.min(100, Number(times) || 1))
    let last: Reply<CompareView> | null = null
    for (let i = 0; i < count; i += 1) {
      const t0 = performance.now()
      last = await reader.client.getCompareView({ ...request, ...broken[bad], asOf: instant(asOf + i) })
      const wallMs = performance.now() - t0
      mark(
        last.ok
          ? { ok: true, i, elapsed: last.meta.elapsed, wallMs, ...countsOf(last.value, rows, timeZone) }
          : { ok: false, i, error: last.error, wallMs },
      )
    }
    setSaid(last?.ok === true ? `compare: ${String(last.value.summaryA.runCount)} against ${String(last.value.summaryB.runCount)} runs` : `compare: ${last?.error.kind ?? 'none'}`)
  }

  return (
    <div className="mt-3 space-y-1" data-testid="compare-readout">
      <div className="flex flex-wrap gap-2 pt-1">
        <input data-testid="compare-scope" className={FIELD} placeholder="all or largest" value={scope} onChange={(e) => { setScope(e.target.value) }} />
        <input data-testid="compare-days" className={FIELD} placeholder="days" value={days} onChange={(e) => { setDays(e.target.value) }} />
        <input data-testid="compare-hide" className={FIELD} placeholder="busiest to hide it" value={hide} onChange={(e) => { setHide(e.target.value) }} />
        <input data-testid="compare-bad" className={FIELD} placeholder="a bad request" value={bad} onChange={(e) => { setBad(e.target.value) }} />
        <input data-testid="compare-times" className={FIELD} placeholder="times" value={times} onChange={(e) => { setTimes(e.target.value) }} />
        <button type="button" data-testid="compare-run" className={BUTTON} onClick={() => { void run() }}>
          getCompareView
        </button>
      </div>
      {said !== '' ? <div data-testid="compare-said">{said}</div> : null}
    </div>
  )
}
