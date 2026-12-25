// A plain readout of `getIndexView` on `#/readouts`, for `app-check index-api`, until
// the Index screen reads the call itself. It sends a request built from the fields
// typed in, `times` times, and marks each reply as `runs:index-reply` with the reader's own
// time (`meta.elapsed`), the page's time, the reply's size as JSON and its counts.
//
// Each request after the first moves `asOf` on by a millisecond: the reader caches a reply by
// request, and the check wants the time to build one. One more request repeats the last, to
// show the cache.

import { instant } from 'agent-logs'
import { useState } from 'react'

import type { DateRangeValue, IndexFilter, IndexView, IndexViewRequest, TimeRangeKey } from './reader/api'
import type { StartedReader } from './reader/start-reader'

const BUTTON = 'rounded-[var(--rx-radius-md)] border border-[var(--rx-border)] px-2 py-0.5 text-[var(--rx-fg)]'
const FIELD = 'rounded-[var(--rx-radius-md)] border border-[var(--rx-border)] bg-transparent px-1 text-[var(--rx-fg)]'
const RANGES: readonly TimeRangeKey[] = ['24h', '7d', '30d', 'all']

/**
 * The est. $ sum's kind, whether it holds any dollars, and its run counts. The figure
 * itself stays out: a check prints only whether it is there.
 */
export function costCountsOf(cost: IndexView['visibleCostEstimate']) {
  const partial = cost.kind === 'unpriced' && cost.partialDollars !== undefined
  return {
    cost: cost.kind,
    costDollars: cost.kind === 'priced' || partial,
    costPricedRuns: cost.kind === 'unpriced' ? (cost.pricedRunCount ?? null) : null,
    costTotalRuns: cost.kind === 'unpriced' ? (cost.totalRunCount ?? null) : null,
  }
}

/** The counts a check compares, and the faded runs by label for the hidden-label check. */
function countsOf(view: IndexView) {
  let runs = 0
  let visibleRuns = 0
  const fadedByLabel: Record<string, number> = {}
  for (const g of view.projectGalaxies) {
    runs += g.totalRuns
    visibleRuns += g.visibleRuns
    for (const r of g.runs) if (!r.visible) fadedByLabel[r.row.sourceLabel] = (fadedByLabel[r.row.sourceLabel] ?? 0) + 1
  }
  return {
    runs,
    visibleRuns,
    projects: view.projectGalaxies.length,
    centers: view.projectGalaxies.map(({ project }) => ({ id: project.id, x: project.galaxyCenter.x, y: project.galaxyCenter.y })),
    days: view.dailyStrip.length,
    stripVisible: view.dailyStrip.reduce((n, d) => n + d.visibleRuns, 0),
    // Per day, for `app-check strip`: each day's start, all its runs and the shown ones.
    dailyDates: view.dailyStrip.map((d) => Number(d.date)),
    dailyTotal: view.dailyStrip.map((d) => d.totalRuns),
    dailyVisible: view.dailyStrip.map((d) => d.visibleRuns),
    brushRange: view.brushRange,
    visibleTokens: view.visibleTokens,
    ...costCountsOf(view.visibleCostEstimate),
    // `app-check rail` matches the rail against these.
    costEstimate: view.visibleCostEstimate,
    families: view.modelBuckets.map((b) => ({ family: b.family, runCount: b.runCount })),
    groups: view.sourceGroups.map((g) => ({ label: g.label, runCount: g.runCount, enabled: g.enabled })),
    fadedByLabel,
  }
}

/** `start,end` in epoch ms, or empty for no brush. */
function brushOf(text: string): DateRangeValue | null {
  const [a, b] = text.split(',').map((p) => Number(p.trim()))
  if (text.trim() === '' || a === undefined || b === undefined || !Number.isFinite(a) || !Number.isFinite(b)) return null
  return { start: instant(a), end: instant(b) }
}

export function IndexReadout({ reader }: { readonly reader: StartedReader | null }) {
  const [range, setRange] = useState('30d')
  const [hidden, setHidden] = useState('')
  const [brush, setBrush] = useState('')
  const [zone, setZone] = useState('')
  const [times, setTimes] = useState('1')
  const [asOfText, setAsOfText] = useState('')
  const [said, setSaid] = useState('')

  if (reader === null) return null

  const run = async (): Promise<void> => {
    const key = RANGES.find((r) => r === range.trim())
    if (key === undefined) {
      setSaid(`range must be one of ${RANGES.join(', ')}`)
      return
    }
    const count = Math.max(1, Math.min(100, Number(times) || 1))
    // A typed `asOf` asks what the Index asked (`app-check strip`); empty is now.
    const asOf = asOfText.trim() === '' || !Number.isFinite(Number(asOfText)) ? Date.now() : Number(asOfText)
    const filters: IndexFilter[] = []
    const base: Omit<IndexViewRequest, 'asOf'> = {
      range: key,
      brush: brushOf(brush),
      timeZone: zone.trim() === '' ? Intl.DateTimeFormat().resolvedOptions().timeZone : zone.trim(),
      hiddenSourceLabels: hidden.split('\n').map((l) => l.trim()).filter((l) => l.length > 0),
      filters,
    }
    let last = ''
    for (let i = 0; i <= count; i += 1) {
      // The extra request repeats the one before it: a cache hit.
      const request: IndexViewRequest = { ...base, asOf: instant(asOf + Math.min(i, count - 1)) }
      const t0 = performance.now()
      const reply = await reader.client.getIndexView(request)
      const wallMs = performance.now() - t0
      const detail = reply.ok
        ? { range: key, asOf: Number(request.asOf), i, cached: i === count, ok: true, indexVersion: reply.meta.indexVersion, elapsed: reply.meta.elapsed, wallMs, bytes: JSON.stringify(reply.value).length, ...countsOf(reply.value) }
        : { range: key, i, cached: i === count, ok: false, error: reply.error, wallMs }
      performance.mark('runs:index-reply', { detail })
      last = reply.ok ? `${key}: ${String(countsOf(reply.value).runs)} runs, ${String(countsOf(reply.value).visibleRuns)} visible` : `${key}: ${reply.error.kind}`
    }
    setSaid(last)
  }

  return (
    <div className="mt-3 space-y-1" data-testid="index-readout">
      <div className="flex flex-wrap gap-2 pt-1">
        <input data-testid="index-range" className={FIELD} placeholder="range" value={range} onChange={(e) => { setRange(e.target.value) }} />
        <textarea data-testid="index-hidden" className={FIELD} rows={1} placeholder="hidden labels, one a line" value={hidden} onChange={(e) => { setHidden(e.target.value) }} />
        <input data-testid="index-brush" className={FIELD} placeholder="brush start,end (ms)" value={brush} onChange={(e) => { setBrush(e.target.value) }} />
        <input data-testid="index-zone" className={FIELD} placeholder="time zone" value={zone} onChange={(e) => { setZone(e.target.value) }} />
        <input data-testid="index-times" className={FIELD} placeholder="times" value={times} onChange={(e) => { setTimes(e.target.value) }} />
        <input data-testid="index-asof" className={FIELD} placeholder="asOf (ms)" value={asOfText} onChange={(e) => { setAsOfText(e.target.value) }} />
        <button type="button" data-testid="index-run" className={BUTTON} onClick={() => { void run() }}>
          getIndexView
        </button>
      </div>
      {said !== '' ? <div data-testid="index-said">{said}</div> : null}
    </div>
  )
}
