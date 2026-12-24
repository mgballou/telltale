// `getProjectTrends`: one project's runs in daily or weekly buckets, split by model family or
// source label, for the three dot charts. Pure: the service passes in what the index holds, and
// nothing here reads a clock or a disk. `asOf` and `timeZone` come from the request.
//
// What the API leaves open, settled here:
// - The window is `getProjectView`'s for the same range, so the buckets' counts, tokens and
//   active time add up to that view's totals.
// - A run goes in the bucket of its `startedAt` in `timeZone`, so no run is in two buckets.
// - A day bucket is every local day the window touches (a `24h` window touches one or two). A
//   week bucket is every Monday-started local week that overlaps the window. A week at either
//   end can reach past the window; only runs inside the window count.
// - Only visible runs count: a hidden source or a filter drops a run from the counts, the
//   slices and `runIds`.
// - A bucket's slices hold the keys with a run in it, in one order for the whole reply: the key
//   with most runs in the window first, then by key. A stacked chart keeps its colors in the
//   same place from column to column.

import { duration, instant, modelFamilyOf, sumCostEstimates } from 'agent-logs'
import type { CostEstimate, RunId } from 'agent-logs'

import { dayIndex, localDays } from '../lib/local-days'
import type { ProjectTrends, ProjectTrendsRequest, TrendBucket, TrendSlice } from './api'
import type { ProjectInputs } from './project-view'
import { checkProjectScope, projectScopeOf } from './project-view'
import type { Checked } from './wire'
import { invalid, isObject } from './wire'

const DAY = 86_400_000
const GRANULARITIES: readonly ProjectTrendsRequest['granularity'][] = ['day', 'week']
const SPLITS: readonly ProjectTrendsRequest['splitBy'][] = ['model', 'source']

export function checkProjectTrendsRequest(params: unknown): Checked<ProjectTrendsRequest> {
  const scope = checkProjectScope(params)
  if (!scope.ok) return scope
  if (!isObject(params)) return { ok: false, error: invalid('params', 'Expected an object') }
  const granularity = GRANULARITIES.find((g) => g === params['granularity'])
  if (granularity === undefined) return { ok: false, error: invalid('granularity', `Expected one of ${GRANULARITIES.join(', ')}`) }
  const splitBy = SPLITS.find((s) => s === params['splitBy'])
  if (splitBy === undefined) return { ok: false, error: invalid('splitBy', `Expected one of ${SPLITS.join(', ')}`) }
  return { ok: true, value: { ...scope.value, granularity, splitBy } }
}

/* --------------------------------------------------------------- weeks -- */

const weekdays = new Map<string, Intl.DateTimeFormat>()

/** True when the local day that starts at `dayStart` is a Monday. */
function startsOnMonday(timeZone: string, dayStart: number): boolean {
  let f = weekdays.get(timeZone)
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' })
    weekdays.set(timeZone, f)
  }
  return f.format(new Date(dayStart)) === 'Mon'
}

/** The start of every Monday-started week that overlaps the days, the first reaching back to its Monday. */
function weekStartsOf(timeZone: string, days: readonly number[]): number[] {
  const first = days[0]
  if (first === undefined) return []
  const mondays = days.filter((d) => startsOnMonday(timeZone, d))
  if (mondays[0] === first) return mondays
  // Back to the Monday before the first day: at most six days, with slack for a clock change.
  const before = localDays(timeZone, first - 10 * DAY, first)
  let monday: number | undefined
  for (let i = before.length - 1; i >= 0 && monday === undefined; i -= 1) {
    const d = before[i]
    if (d !== undefined && startsOnMonday(timeZone, d)) monday = d
  }
  return monday === undefined ? mondays : [monday, ...mondays]
}

/* ------------------------------------------------------------- the view -- */

interface Tally {
  runs: number
  tokens: number
  active: number
}

interface Bucket {
  readonly start: number
  runs: number
  tokens: number
  active: number
  readonly costs: CostEstimate[]
  readonly slices: Map<string, Tally>
  readonly ids: RunId[]
}

export function projectTrendsOf(request: ProjectTrendsRequest, inputs: ProjectInputs): Checked<ProjectTrends> {
  const scope = projectScopeOf(request, inputs)
  if (!scope.ok) return scope
  const { window, runs } = scope.value
  const { timeZone } = request

  const days = localDays(timeZone, window.start, window.end)
  const starts = request.granularity === 'day' ? days : weekStartsOf(timeZone, days)
  const buckets: Bucket[] = starts.map((start) => ({ start, runs: 0, tokens: 0, active: 0, costs: [], slices: new Map(), ids: [] }))
  const totals = new Map<string, number>()

  // `runs` is newest first, so each bucket's ids are too.
  for (const { entry, visible } of runs) {
    if (!visible) continue
    const bucket = buckets[dayIndex(starts, Number(entry.startedAt))]
    if (bucket === undefined) continue
    const key = request.splitBy === 'model' ? modelFamilyOf(entry.primaryModel) : entry.sourceLabel
    bucket.runs += 1
    bucket.tokens += entry.tokensTotal
    bucket.active += entry.activeDuration
    bucket.costs.push(entry.costEstimate)
    bucket.ids.push(entry.runId)
    const slice = bucket.slices.get(key) ?? { runs: 0, tokens: 0, active: 0 }
    slice.runs += 1
    slice.tokens += entry.tokensTotal
    slice.active += entry.activeDuration
    bucket.slices.set(key, slice)
    totals.set(key, (totals.get(key) ?? 0) + 1)
  }

  const order = [...totals].sort(([a, m], [b, n]) => n - m || (a < b ? -1 : 1)).map(([key]) => key)
  const out: TrendBucket[] = buckets.map((b) => ({
    bucketStart: instant(Math.max(0, b.start)),
    runCount: b.runs,
    tokensTotal: b.tokens,
    activeDuration: duration(b.active),
    costEstimate: sumCostEstimates(b.costs),
    breakdown: order.flatMap((key): TrendSlice[] => {
      const s = b.slices.get(key)
      return s === undefined ? [] : [{ key, runCount: s.runs, tokensTotal: s.tokens, activeDuration: duration(s.active) }]
    }),
    runIds: b.ids,
  }))

  return { ok: true, value: { granularity: request.granularity, splitBy: request.splitBy, window, buckets: out } }
}
