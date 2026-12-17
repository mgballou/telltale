// `getCompareView`: two periods of one project, or of all projects, read from the scan index.
// `periodA` is the baseline and `periodB` the window under study; every change reads from A
// to B. Pure: the service passes in what the index holds, and nothing here reads a clock or a
// disk.
//
// - A run belongs to a period when it starts inside it (`start <= t < end`). Hidden source
//   labels and filters drop runs outright: there is no faded run here.
// - A request may leave `periodA` null; `baselineBefore` fills it, and the reply says which
//   window it used.
// - A change is `null` when the baseline is zero, or when either side misses a figure: a run
//   with no token usage leaves its period's tokens and dollars unmeasured, and a model with no
//   rate leaves its dollars so. The totals still show what is known.
// - `sparkWindow` runs from the earlier start to the later end, one point a local day. A day
//   with no runs is 0; a day that misses a figure is `null`.

import { duration, instant, modelFamilyOf, projectId, sumCostEstimates, TOOL_CATEGORIES } from 'agent-logs'
import type { CostEstimate, Instant, Project, ProjectId, ScanIndexEntry, ToolCategory } from 'agent-logs'

import type {
  CompareMetric,
  CompareRow,
  CompareView,
  CompareViewRequest,
  DateRangeValue,
  ModelShare,
  PeriodSummary,
  ToolShare,
} from './api'
import { checkIndexViewRequest, dayIndex, isTime, localDays, passes } from './index-view'
import type { Checked } from './wire'
import { brandOf, invalid, isObject } from './wire'

const HOUR = 3_600_000
const DAY = 24 * HOUR
/** A period is at most a leap year, with an hour for a clock change. */
const PERIOD_MAX = 366 * DAY + HOUR
/** From the earlier start to the later end: the sparklines draw a point for each day of it. */
const SPAN_MAX = 3660 * DAY

const at = (ms: number): Instant => instant(Math.max(0, ms))

/* ------------------------------------------------------------ the periods -- */

const startsADay = (timeZone: string, t: number): boolean => localDays(timeZone, t, t + 1)[0] === t

/**
 * The baseline for `period`: the window of the same length just before it. Whole local days
 * give as many whole local days, so a week stays a week across a clock change; any other
 * window gives the same number of milliseconds.
 */
export function baselineBefore(period: DateRangeValue, timeZone: string): DateRangeValue {
  const { start, end } = period
  if (!startsADay(timeZone, start) || !startsADay(timeZone, end)) return { start: at(start - (end - start)), end: start }
  const count = localDays(timeZone, start, end).length
  // Three days of slack cover a clock change and a date a zone skipped.
  const before = localDays(timeZone, start - (count + 3) * DAY, start)
  return { start: at(before[before.length - count] ?? start - (end - start)), end: start }
}

/* ------------------------------------------------------------- the check -- */

function checkPeriod(field: 'periodA' | 'periodB', value: unknown): Checked<DateRangeValue> {
  if (!isObject(value) || !isTime(value['start']) || !isTime(value['end']) || value['start'] >= value['end']) {
    return { ok: false, error: invalid(field, 'Expected { start, end } in epoch milliseconds, with start before end') }
  }
  if (value['end'] - value['start'] > PERIOD_MAX) return { ok: false, error: invalid(field, 'A period is at most 366 days') }
  return { ok: true, value: { start: at(value['start']), end: at(value['end']) } }
}

export function checkCompareViewRequest(params: unknown): Checked<CompareViewRequest> {
  if (!isObject(params)) return { ok: false, error: invalid('params', 'Expected an object') }
  // The scope fields are the Index's, checked the same way.
  const shared = checkIndexViewRequest({ ...params, range: 'all', brush: null })
  if (!shared.ok) return shared
  const { scope } = params
  if (typeof scope !== 'string') return { ok: false, error: invalid('scope', 'Expected a project id or "all"') }
  let checkedScope: ProjectId | 'all' = 'all'
  if (scope !== 'all') {
    const id = brandOf('scope', () => projectId(scope))
    if (!id.ok) return id
    checkedScope = id.value
  }
  const periodB = checkPeriod('periodB', params['periodB'])
  if (!periodB.ok) return periodB
  let periodA: DateRangeValue | null = null
  if (params['periodA'] !== null) {
    const checked = checkPeriod('periodA', params['periodA'])
    if (!checked.ok) return checked
    periodA = checked.value
    if (Math.max(periodA.end, periodB.value.end) - Math.min(periodA.start, periodB.value.start) > SPAN_MAX) {
      return { ok: false, error: invalid('periodA', 'The two periods are more than ten years apart') }
    }
  }
  const { asOf, timeZone, hiddenSourceLabels, filters } = shared.value
  return { ok: true, value: { scope: checkedScope, periodA, periodB: periodB.value, asOf, timeZone, hiddenSourceLabels, filters } }
}

/* ------------------------------------------------------------- the tallies -- */

/** The running sums of one period or one day. */
interface Tally {
  runs: number
  tokens: number
  /** Some run gave no token usage, so `tokens` is only what is known. */
  tokensMissing: boolean
  active: number
  waits: number
  waited: number
  readonly costs: CostEstimate[]
}

const emptyTally = (): Tally => ({ runs: 0, tokens: 0, tokensMissing: false, active: 0, waits: 0, waited: 0, costs: [] })

function add(t: Tally, e: ScanIndexEntry): void {
  t.runs += 1
  t.tokens += e.tokensTotal
  if (e.tokens.kind === 'unmeasured') t.tokensMissing = true
  t.active += e.activeDuration
  t.waits += e.waitCount
  t.waited += e.totalWaitDuration
  t.costs.push(e.costEstimate)
}

type Key = CompareMetric['key']
const KEYS: readonly Key[] = ['runs', 'tokens', 'active', 'costEstimate', 'waitedOnYou']

/** One row's figure from a tally; `null` where the logs do not give all of it. */
function figureOf(t: Tally, key: Key): number | null {
  switch (key) {
    case 'runs':
      return t.runs
    case 'tokens':
      return t.tokensMissing ? null : t.tokens
    case 'active':
      return t.active
    case 'costEstimate': {
      const cost = sumCostEstimates(t.costs)
      return cost.kind === 'priced' ? cost.dollars : null
    }
    case 'waitedOnYou':
      return t.waited
  }
}

function metricOf(key: Key, a: Tally, b: Tally, days: readonly number[], byDay: readonly Tally[]): CompareMetric {
  const from = figureOf(a, key)
  const to = figureOf(b, key)
  const deltaPercent = from === null || to === null || from === 0 ? null : ((to - from) / from) * 100
  let polarity: CompareMetric['polarity'] = 'neutral'
  if (key === 'waitedOnYou' && deltaPercent !== null && deltaPercent !== 0) polarity = deltaPercent < 0 ? 'good' : 'bad'
  const dailySparkline = days.map((date, i) => {
    const t = byDay[i]
    return { date: at(date), value: t === undefined || t.runs === 0 ? 0 : figureOf(t, key) }
  })
  return { key, deltaPercent, polarity, dailySparkline }
}

const summaryOf = (t: Tally): PeriodSummary => ({
  runCount: t.runs,
  tokensTotal: t.tokens,
  activeDuration: duration(t.active),
  costEstimate: sumCostEstimates(t.costs),
  waitCount: t.waits,
  totalWaitDuration: duration(t.waited),
})

/* ---------------------------------------------------------- rows and mixes -- */

/** What the galaxy cards and their tooltips read; no log path. */
function compareRowOf(e: ScanIndexEntry): CompareRow {
  return {
    runId: e.runId,
    sourceLabel: e.sourceLabel,
    projectId: e.projectId,
    projectName: e.projectName,
    title: e.title,
    primaryModel: e.primaryModel,
    startedAt: e.startedAt,
    wallDuration: e.wallDuration,
    subAgentCount: e.subAgentCount,
    tokensTotal: e.tokensTotal,
    costEstimate: e.costEstimate,
  }
}

const share = (part: number, whole: number): number => (whole === 0 ? 0 : Math.round((part / whole) * 1000) / 10)

function modelMixOf(entries: readonly ScanIndexEntry[]): ModelShare[] {
  const families = new Map<string, { models: Set<string>; count: number }>()
  for (const e of entries) {
    const family = modelFamilyOf(e.primaryModel)
    const held = families.get(family) ?? { models: new Set<string>(), count: 0 }
    held.models.add(e.primaryModel)
    held.count += 1
    families.set(family, held)
  }
  return [...families]
    .map(([family, f]) => ({ family, models: [...f.models].sort(), runCount: f.count, sharePercent: share(f.count, entries.length) }))
    .sort((a, b) => b.runCount - a.runCount || (a.family < b.family ? -1 : 1))
}

/** Tool steps by category, in the categories' own order; agent calls count as `Other`. */
function toolMixOf(entries: readonly ScanIndexEntry[]): ToolShare[] {
  const counts = new Map<ToolCategory, number>()
  let total = 0
  for (const e of entries) {
    for (const category of TOOL_CATEGORIES) {
      const n = e.toolCounts[category]
      const shown = category === 'Agent' ? 'Other' : category
      counts.set(shown, (counts.get(shown) ?? 0) + n)
      total += n
    }
  }
  return TOOL_CATEGORIES.flatMap((category) => {
    const count = counts.get(category) ?? 0
    return count === 0 ? [] : [{ category, count, sharePercent: share(count, total) }]
  })
}

/* --------------------------------------------------------------- the view -- */

/** What the index holds, as the service reads it. */
export interface CompareInputs {
  readonly entries: readonly ScanIndexEntry[]
  readonly projects: readonly Project[]
}

const newestFirst = (a: ScanIndexEntry, b: ScanIndexEntry): number => b.startedAt - a.startedAt || (a.runId < b.runId ? -1 : 1)

export function compareViewOf(request: CompareViewRequest, inputs: CompareInputs): Checked<CompareView> {
  const { scope, periodB, timeZone } = request
  const projects = new Map(inputs.projects.map((p) => [p.id, p]))
  let scopeProject: Project | null = null
  if (scope !== 'all') {
    scopeProject = projects.get(scope) ?? null
    if (scopeProject === null) return { ok: false, error: { kind: 'not-found', what: 'project', id: scope } }
  }
  const periodA = request.periodA ?? baselineBefore(periodB, timeZone)
  const sparkWindow: DateRangeValue = { start: at(Math.min(periodA.start, periodB.start)), end: at(Math.max(periodA.end, periodB.end)) }
  const days = localDays(timeZone, sparkWindow.start, sparkWindow.end)
  const byDay = days.map(emptyTally)

  const hidden = new Set(request.hiddenSourceLabels)
  const inA: ScanIndexEntry[] = []
  const inB: ScanIndexEntry[] = []
  const a = emptyTally()
  const b = emptyTally()
  const runsByProject = new Map<ProjectId, number>()
  for (const e of inputs.entries) {
    const t = Number(e.startedAt)
    if (t < sparkWindow.start || t >= sparkWindow.end) continue
    if (scope !== 'all' && e.projectId !== scope) continue
    if (hidden.has(e.sourceLabel) || !request.filters.every((f) => passes(e, f))) continue
    const day = byDay[dayIndex(days, t)]
    if (day !== undefined) add(day, e)
    const isA = t >= periodA.start && t < periodA.end
    const isB = t >= periodB.start && t < periodB.end
    if (isA) {
      inA.push(e)
      add(a, e)
    }
    if (isB) {
      inB.push(e)
      add(b, e)
    }
    if (isA || isB) runsByProject.set(e.projectId, (runsByProject.get(e.projectId) ?? 0) + 1)
  }
  inA.sort(newestFirst)
  inB.sort(newestFirst)

  const shown =
    scopeProject !== null
      ? [scopeProject]
      : [...runsByProject]
          .sort(([x, m], [y, n]) => n - m || (x < y ? -1 : 1))
          .flatMap(([id]) => projects.get(id) ?? [])

  return {
    ok: true,
    value: {
      scope,
      scopeProject,
      periodA,
      periodB,
      projects: shown,
      periodARuns: inA.map(compareRowOf),
      periodBRuns: inB.map(compareRowOf),
      summaryA: summaryOf(a),
      summaryB: summaryOf(b),
      metrics: KEYS.map((key) => metricOf(key, a, b, days, byDay)),
      sparkWindow,
      modelMixA: modelMixOf(inA),
      modelMixB: modelMixOf(inB),
      toolMixA: toolMixOf(inA),
      toolMixB: toolMixOf(inB),
    },
  }
}
