// A plain readout of `getProjectView` and `getProjectTrends` on `#/readouts`, for `app-check
// project-api`, until the Project screen sends the calls itself. It asks for the project with
// the most runs, as the Index counts them, and anchors `asOf` on the newest indexed run so every
// range holds runs whatever the date is. Each reply is marked as `runs:project-reply` with the
// reader's own time, the page's time, the reply's size as JSON, its counts, and the counts
// `getIndexView` gives for the same range. No id, title or label is marked.

import { instant, projectId, sumCostEstimates } from 'agent-logs'
import { useState } from 'react'

import type { IndexView, ProjectTrends, ProjectView, TimeRangeKey } from './reader/api'
import { localDays } from './reader/index-view'
import type { StartedReader } from './reader/start-reader'

const BUTTON = 'rounded-[var(--rx-radius-md)] border border-[var(--rx-border)] px-2 py-0.5 text-[var(--rx-fg)]'
const FIELD = 'rounded-[var(--rx-radius-md)] border border-[var(--rx-border)] bg-transparent px-1 text-[var(--rx-fg)]'
const RANGES: readonly TimeRangeKey[] = ['24h', '7d', '30d', 'all']

const sizeOf = (v: unknown): number => new TextEncoder().encode(JSON.stringify(v)).length
const sumOf = <T,>(xs: readonly T[], pick: (x: T) => number): number => xs.reduce((n, x) => n + pick(x), 0)
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** The view's counts beside the Index's for the same project and range. */
function viewCounts(view: ProjectView, index: IndexView, timeZone: string) {
  const galaxy = index.projectGalaxies.find((g) => g.project.id === view.project.id)
  const shown = galaxy?.runs.filter((r) => r.visible) ?? []
  const text = JSON.stringify(view)
  return {
    bytes: new TextEncoder().encode(text).length,
    runCount: view.totals.runCount,
    runsLength: view.runs.length,
    hiddenRuns: view.runs.filter((r) => !r.visible).length,
    families: view.byModel.length,
    categories: view.byTool.length,
    modelShare: Math.round(sumOf(view.byModel, (m) => m.sharePercent)),
    toolShare: Math.round(sumOf(view.byTool, (t) => t.sharePercent)),
    windowDays: localDays(timeZone, view.window.start, view.window.end).length,
    sameWindow: view.window.start === index.window.start && view.window.end === index.window.end,
    indexVisible: galaxy?.visibleRuns ?? 0,
    indexTotal: galaxy?.totalRuns ?? 0,
    tokensMatch: view.totals.tokensTotal === sumOf(shown, (r) => r.row.tokensTotal),
    costMatch: same(view.totals.costEstimate, sumCostEstimates(shown.map((r) => r.row.costEstimate))),
    activeMatch: view.totals.activeDuration === sumOf(shown, (r) => r.row.activeDuration),
    noPlan: !text.includes('planWindow'),
  }
}

/** The trends' counts beside the view's totals for the same project and range. */
function trendCounts(trends: ProjectTrends, view: ProjectView, timeZone: string) {
  const ids = trends.buckets.flatMap((b) => b.runIds)
  return {
    bytes: sizeOf(trends),
    buckets: trends.buckets.length,
    nonEmpty: trends.buckets.filter((b) => b.runCount > 0).length,
    runIds: ids.length,
    uniqueRunIds: new Set(ids).size,
    sumRuns: sumOf(trends.buckets, (b) => b.runCount),
    sumTokens: sumOf(trends.buckets, (b) => b.tokensTotal),
    sumActive: sumOf(trends.buckets, (b) => b.activeDuration),
    viewRuns: view.totals.runCount,
    viewTokens: view.totals.tokensTotal,
    viewActive: view.totals.activeDuration,
    windowDays: localDays(timeZone, trends.window.start, trends.window.end).length,
    sameWindow: trends.window.start === view.window.start && trends.window.end === view.window.end,
    slices: sumOf(trends.buckets, (b) => b.breakdown.length),
    sliceRuns: sumOf(trends.buckets, (b) => sumOf(b.breakdown, (s) => s.runCount)),
  }
}

export function ProjectReadout({ reader }: { readonly reader: StartedReader | null }) {
  const [call, setCall] = useState('view')
  const [range, setRange] = useState('30d')
  const [granularity, setGranularity] = useState('day')
  const [split, setSplit] = useState('model')
  const [hide, setHide] = useState('')
  const [bad, setBad] = useState('')
  const [times, setTimes] = useState('1')
  const [said, setSaid] = useState('')

  if (reader === null) return null

  const mark = (detail: Record<string, unknown>): void => {
    performance.mark('runs:project-reply', { detail })
  }

  const run = async (): Promise<void> => {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const key = RANGES.find((r) => r === range) ?? '30d'
    const everything = { hiddenSourceLabels: [], filters: [] } as const
    const first = await reader.client.getIndexView({ range: 'all', brush: null, asOf: instant(Date.now()), timeZone, ...everything })
    if (!first.ok) {
      mark({ ok: false, error: first.error })
      return
    }
    // Galaxies come with the most runs first, so the first is the largest project.
    const largest = first.value.projectGalaxies[0]
    if (largest === undefined) {
      mark({ ok: false, error: { kind: 'internal', why: 'no project in the index' } })
      return
    }
    const latest = largest.runs.reduce((n, r) => Math.max(n, r.row.startedAt), 0)
    const asOf = latest + 1
    // The busiest label among the project's runs in range, to hide it.
    const counts = new Map<string, number>()
    for (const r of largest.runs) counts.set(r.row.sourceLabel, (counts.get(r.row.sourceLabel) ?? 0) + 1)
    const busiest = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''
    const hiddenSourceLabels = hide === 'busiest' ? [busiest] : []
    const scope = { asOf: instant(asOf), timeZone, hiddenSourceLabels, filters: [] }
    const id = bad === 'unknown-id' ? projectId('no-such-project') : largest.project.id
    const zone = bad === 'unknown-zone' ? 'Mars/Olympus' : timeZone

    const index = await reader.client.getIndexView({ range: key, brush: null, ...scope })
    if (!index.ok) {
      mark({ ok: false, error: index.error })
      return
    }
    const count = Math.max(1, Math.min(100, Number(times) || 1))
    let said = ''
    if (call === 'view') {
      for (let i = 0; i < count; i += 1) {
        const t0 = performance.now()
        const reply = await reader.client.getProjectView({ ...scope, timeZone: zone, projectId: id, range: key, asOf: instant(asOf) })
        const wallMs = performance.now() - t0
        mark(reply.ok ? { ok: true, call, i, range: key, elapsed: reply.meta.elapsed, wallMs, ...viewCounts(reply.value, index.value, timeZone) } : { ok: false, call, i, error: reply.error, wallMs })
        said = reply.ok ? `view: ${String(reply.value.totals.runCount)} runs` : `view: ${reply.error.kind}`
      }
    } else {
      const view = await reader.client.getProjectView({ ...scope, projectId: largest.project.id, range: key })
      if (!view.ok) {
        mark({ ok: false, call, error: view.error })
        return
      }
      const granular = granularity === 'week' ? 'week' : 'day'
      const splitBy = split === 'source' ? 'source' : 'model'
      for (let i = 0; i < count; i += 1) {
        const t0 = performance.now()
        const reply = await reader.client.getProjectTrends({ ...scope, timeZone: zone, projectId: id, range: key, granularity: granular, splitBy, asOf: instant(asOf) })
        const wallMs = performance.now() - t0
        mark(
          reply.ok
            ? { ok: true, call, i, range: key, granularity: granular, splitBy, elapsed: reply.meta.elapsed, wallMs, ...trendCounts(reply.value, view.value, timeZone) }
            : { ok: false, call, i, error: reply.error, wallMs },
        )
        said = reply.ok ? `trends: ${String(reply.value.buckets.length)} buckets` : `trends: ${reply.error.kind}`
      }
    }
    setSaid(said)
  }

  return (
    <div className="mt-3 space-y-1" data-testid="project-readout">
      <div className="flex flex-wrap gap-2 pt-1">
        <input data-testid="project-call" className={FIELD} placeholder="view or trends" value={call} onChange={(e) => { setCall(e.target.value) }} />
        <input data-testid="project-range" className={FIELD} placeholder="24h 7d 30d all" value={range} onChange={(e) => { setRange(e.target.value) }} />
        <input data-testid="project-granularity" className={FIELD} placeholder="day or week" value={granularity} onChange={(e) => { setGranularity(e.target.value) }} />
        <input data-testid="project-split" className={FIELD} placeholder="model or source" value={split} onChange={(e) => { setSplit(e.target.value) }} />
        <input data-testid="project-hide" className={FIELD} placeholder="busiest to hide it" value={hide} onChange={(e) => { setHide(e.target.value) }} />
        <input data-testid="project-bad" className={FIELD} placeholder="unknown-id or unknown-zone" value={bad} onChange={(e) => { setBad(e.target.value) }} />
        <input data-testid="project-times" className={FIELD} placeholder="times" value={times} onChange={(e) => { setTimes(e.target.value) }} />
        <button type="button" data-testid="project-run" className={BUTTON} onClick={() => { void run() }}>
          getProjectView / getProjectTrends
        </button>
      </div>
      {said !== '' ? <div data-testid="project-said">{said}</div> : null}
    </div>
  )
}
