// `getIndexView`: the scan index turned into the Index's
// galaxies, rail totals, source groups and day strip, for a range, a brush, hidden source
// labels and ⌘K filters. Pure: the service passes in what the index holds, and nothing here
// reads a clock or a disk. `asOf` and `timeZone` come from the request.
//
// How a range becomes dates (the API names the keys, not their dates; settled here):
// - `7d` and `30d` are whole local days ending with the day of `asOf`: with `asOf` on Nov 21,
//   `30d` is Oct 23 to Nov 21.
// - `24h` is the 24 hours up to and including `asOf`.
// - `all` starts on the local day of the earliest indexed run and ends with the day of
//   `asOf` (or of the latest run, if a clock put one later).
// The strip holds every local day the window touches, so `24h` shows two.
//
// What `visible` means: a run is visible when its label is not hidden, it passes every
// filter, and it starts inside the brush. The strip's `visibleRuns` and `runsByFamily` leave
// the brush out: the brush picks days on the strip, and the strip still draws the others.

import { instant, modelFamilyOf, sumCostEstimates } from 'agent-logs'
import type { Instant, Project, ProjectId, ScanIndexEntry, Source } from 'agent-logs'

import type {
  DailyStripCount,
  DateRangeValue,
  GalaxyRun,
  IndexFilter,
  IndexRow,
  IndexView,
  IndexViewRequest,
  ModelShare,
  ProjectGalaxy,
  SourceGroup,
  TimeRangeKey,
} from './api'
import type { Checked } from './wire'
import { invalid, isObject } from './wire'

const DAY = 86_400_000
const RANGES: readonly TimeRangeKey[] = ['24h', '7d', '30d', 'all']
const FILTER_KINDS: readonly IndexFilter['kind'][] = ['project', 'model', 'source', 'tool', 'file']

const at = (ms: number): Instant => instant(Math.max(0, ms))

/* ------------------------------------------------------------ local days -- */

const formats = new Map<string, Intl.DateTimeFormat>()

function formatOf(timeZone: string): Intl.DateTimeFormat {
  let f = formats.get(timeZone)
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
    formats.set(timeZone, f)
  }
  return f
}

interface Wall { readonly y: number; readonly m: number; readonly d: number; readonly h: number; readonly mi: number; readonly s: number }

function wallAt(timeZone: string, t: number): Wall {
  const n: Record<string, number> = {}
  for (const p of formatOf(timeZone).formatToParts(new Date(t))) if (p.type !== 'literal') n[p.type] = Number(p.value)
  return { y: n['year'] ?? 1970, m: n['month'] ?? 1, d: n['day'] ?? 1, h: n['hour'] ?? 0, mi: n['minute'] ?? 0, s: n['second'] ?? 0 }
}

/** Local time minus UTC at `t`, in ms. */
function offsetAt(timeZone: string, t: number): number {
  const w = wallAt(timeZone, t)
  return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s) - Math.floor(t / 1000) * 1000
}

/** The local date holding `t`, as that date's UTC midnight, so dates compare as numbers. */
function dateAt(timeZone: string, t: number): number {
  const w = wallAt(timeZone, t)
  return Date.UTC(w.y, w.m - 1, w.d)
}

const HOUR = 3_600_000
const starts = new Map<string, number>()

/**
 * The first instant of local day y-m-d: its midnight, or where a clock change skipped midnight
 * (Santiago 2026-09-06 starts at 01:00, Danmarkshavn 1996-01-01 at 03:00), the first instant
 * that exists; where midnight came twice (Havana 2026-11-01, Amman 1995-09-15), the first.
 * Where a zone skipped the whole date (Apia 2011-12-30), the start of the next date.
 *
 * Every local midnight lies within 14 h of the date's UTC midnight, so the offsets in force
 * 16 h either side give it at once on nearly every day. A start counts only if one second
 * before it falls on an earlier date; when neither offset gives one, a search by halves finds
 * the first second on the date.
 */
function dayStartOf(timeZone: string, y: number, m: number, d: number): number {
  const wall = Date.UTC(y, m - 1, d)
  const key = `${timeZone} ${String(wall)}`
  const known = starts.get(key)
  if (known !== undefined) return known
  let start = Infinity
  for (const offset of new Set([offsetAt(timeZone, wall - 16 * HOUR), offsetAt(timeZone, wall + 16 * HOUR)])) {
    const t = wall - offset
    const w = wallAt(timeZone, t)
    if (t < start && Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s) === wall) start = t
  }
  if (start === Infinity || dateAt(timeZone, start - 1000) >= wall) {
    // No zone has been 26 h from UTC, so `lo` is on an earlier date and `hi` on this one or later.
    let lo = Math.floor((wall - 26 * HOUR) / 1000)
    let hi = start === Infinity ? Math.ceil((wall + 26 * HOUR) / 1000) : start / 1000
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2)
      if (dateAt(timeZone, mid * 1000) >= wall) hi = mid
      else lo = mid
    }
    start = hi * 1000
  }
  if (starts.size >= 50_000) starts.clear()
  starts.set(key, start)
  return start
}

/** The start of the local day holding `t`. */
function dayStartAt(timeZone: string, t: number): number {
  const w = wallAt(timeZone, t)
  return dayStartOf(timeZone, w.y, w.m, w.d)
}

/**
 * The start of the local day `days` after the one that starts at `start`. A zone can skip a
 * whole date (Pacific/Apia skipped 30 Dec 2011); such a date has no start, so this moves on to
 * the next date that exists, in the same direction.
 */
function dayStartAfter(timeZone: string, start: number, days: number): number {
  const w = wallAt(timeZone, start)
  const step = days < 0 ? -1 : 1
  for (let k = days; ; k += step) {
    const next = new Date(Date.UTC(w.y, w.m - 1, w.d + k))
    const t = dayStartOf(timeZone, next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate())
    const got = wallAt(timeZone, t)
    // No zone has skipped two dates in a row; the bound only keeps a broken zone from looping.
    if (Date.UTC(got.y, got.m - 1, got.d) === next.getTime() || Math.abs(k - days) >= 2) return t
  }
}

/** The start of the local day after the one that starts at `start`: the day strip's brush ends there. */
export const nextDayStart = (timeZone: string, start: number): number => dayStartAfter(timeZone, start, 1)

/** Every local day start from the day holding `from` up to, not including, `to`. */
export function localDays(timeZone: string, from: number, to: number): number[] {
  const days: number[] = []
  for (let d = dayStartAt(timeZone, from); d < to; ) {
    days.push(d)
    const next = dayStartAfter(timeZone, d, 1)
    // Only a broken zone could fail to move forward; step a plain day so the loop still ends.
    d = next > d ? next : d + DAY
  }
  return days
}

/** The range resolved to dates; `earliest` and `latest` are the indexed runs' starts, null with none. */
export function windowOf(range: TimeRangeKey, asOf: number, timeZone: string, earliest: number | null, latest: number | null): DateRangeValue {
  if (range === '24h') return { start: at(asOf - DAY), end: at(asOf + 1) }
  const today = dayStartAt(timeZone, asOf)
  if (range === 'all') {
    const last = latest !== null && latest > asOf ? dayStartAt(timeZone, latest) : today
    return { start: at(earliest === null ? today : Math.min(today, dayStartAt(timeZone, earliest))), end: at(dayStartAfter(timeZone, last, 1)) }
  }
  const days = range === '7d' ? 7 : 30
  return { start: at(dayStartAfter(timeZone, today, -(days - 1))), end: at(dayStartAfter(timeZone, today, 1)) }
}

/* ------------------------------------------------------------- the check -- */

export const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

export function knownZone(timeZone: string): boolean {
  try {
    formatOf(timeZone)
    return true
  } catch {
    return false
  }
}

/** The request's fields, each checked; the brush is checked against the window in `indexViewOf`. */
export function checkIndexViewRequest(params: unknown): Checked<IndexViewRequest> {
  if (!isObject(params)) return { ok: false, error: invalid('params', 'Expected an object') }
  const { range, brush, asOf, timeZone, hiddenSourceLabels, filters } = params
  const rangeKey = RANGES.find((r) => r === range)
  if (rangeKey === undefined) return { ok: false, error: invalid('range', `Expected one of ${RANGES.join(', ')}`) }
  if (!isTime(asOf)) return { ok: false, error: invalid('asOf', 'Expected epoch milliseconds') }
  if (typeof timeZone !== 'string' || timeZone.length === 0 || !knownZone(timeZone)) {
    return { ok: false, error: invalid('timeZone', 'Expected an IANA time zone this machine knows') }
  }
  if (!Array.isArray(hiddenSourceLabels) || !hiddenSourceLabels.every((l): l is string => typeof l === 'string')) {
    return { ok: false, error: invalid('hiddenSourceLabels', 'Expected a list of source labels') }
  }
  const filterList: unknown = filters
  if (!Array.isArray(filterList)) return { ok: false, error: invalid('filters', 'Expected a list of filters') }
  const checkedFilters: IndexFilter[] = []
  for (const f of filterList) {
    const kind = isObject(f) ? FILTER_KINDS.find((k) => k === f['kind']) : undefined
    const value = isObject(f) ? f['value'] : undefined
    if (kind === undefined || typeof value !== 'string') {
      return { ok: false, error: invalid('filters', `Each filter is { kind: ${FILTER_KINDS.join(' | ')}, value: string }`) }
    }
    checkedFilters.push({ kind, value })
  }
  let checkedBrush: DateRangeValue | null = null
  if (brush !== null) {
    if (!isObject(brush) || !isTime(brush['start']) || !isTime(brush['end']) || brush['start'] >= brush['end']) {
      return { ok: false, error: invalid('brush', 'Expected null or { start, end } with start before end') }
    }
    checkedBrush = { start: at(brush['start']), end: at(brush['end']) }
  }
  return {
    ok: true,
    value: {
      range: rangeKey,
      brush: checkedBrush,
      asOf: at(asOf),
      timeZone,
      hiddenSourceLabels: [...hiddenSourceLabels],
      filters: checkedFilters,
    },
  }
}

/* --------------------------------------------------------------- the view -- */

/** What the index holds, as the service reads it. */
export interface IndexInputs {
  readonly entries: readonly ScanIndexEntry[]
  readonly projects: readonly Project[]
  readonly sources: readonly Source[]
}

/** A `ScanIndexEntry` without the lists that would make a 10,000-run reply tens of MB. */
export function indexRowOf(e: ScanIndexEntry): IndexRow {
  return {
    runId: e.runId,
    sourceId: e.sourceId,
    sourceLabel: e.sourceLabel,
    projectId: e.projectId,
    projectName: e.projectName,
    runner: e.runner,
    rootFilePath: e.rootFilePath,
    title: e.title,
    primaryModel: e.primaryModel,
    startedAt: e.startedAt,
    endedAt: e.endedAt,
    wallDuration: e.wallDuration,
    activeDuration: e.activeDuration,
    stepCount: e.stepCount,
    subAgentCount: e.subAgentCount,
    turnCount: e.turnCount,
    waitCount: e.waitCount,
    totalWaitDuration: e.totalWaitDuration,
    toolCounts: e.toolCounts,
    tokensByModel: e.tokensByModel,
    tokensTotal: e.tokensTotal,
    costEstimate: e.costEstimate,
  }
}

/** True when `e` passes `f`. */
export function passes(e: ScanIndexEntry, f: IndexFilter): boolean {
  switch (f.kind) {
    case 'project':
      return e.projectId === f.value
    case 'model':
      return modelFamilyOf(e.primaryModel) === f.value
    case 'source':
      return e.sourceLabel === f.value
    case 'tool':
      return e.toolsUsed.includes(f.value)
    case 'file':
      return e.filesTouched.some((p) => p === f.value)
  }
}

const WORST: readonly Source['status'][] = ['error', 'warning', 'scanning', 'ok']
const worstOf = (a: Source['status'], b: Source['status']): Source['status'] => (WORST.indexOf(a) <= WORST.indexOf(b) ? a : b)

const share = (part: number, whole: number): number => (whole === 0 ? 0 : Math.round((part / whole) * 1000) / 10)

/** The last day start at or before `t`, by binary search; -1 before the first. */
export function dayIndex(days: readonly number[], t: number): number {
  let lo = 0
  let hi = days.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if ((days[mid] ?? Infinity) <= t) {
      found = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return found
}

/** The earliest and latest run starts, null with no runs. */
export function spanOf(entries: readonly ScanIndexEntry[]): { readonly earliest: number | null; readonly latest: number | null } {
  let earliest: number | null = null
  let latest: number | null = null
  for (const e of entries) {
    const t = Number(e.startedAt)
    if (earliest === null || t < earliest) earliest = t
    if (latest === null || t > latest) latest = t
  }
  return { earliest, latest }
}

export function indexViewOf(request: IndexViewRequest, inputs: IndexInputs): Checked<IndexView> {
  const { timeZone } = request
  const { earliest, latest } = spanOf(inputs.entries)
  const window = windowOf(request.range, Number(request.asOf), timeZone, earliest, latest)
  const brush = request.brush
  if (brush !== null && (brush.start < window.start || brush.end > window.end)) {
    return { ok: false, error: invalid('brush', 'The brush must lie inside the range') }
  }

  const hidden = new Set(request.hiddenSourceLabels)
  const days = localDays(timeZone, window.start, window.end)
  const strip = days.map(() => ({ total: 0, shown: 0, families: new Map<string, number>() }))
  const galaxies = new Map<ProjectId, { total: number; shown: number; runs: GalaxyRun[] }>()
  const byLabel = new Map<string, number>()
  const families = new Map<string, { models: Set<string>; count: number }>()
  const costs = []
  let visibleRuns = 0
  let visibleTokens = 0

  for (const e of inputs.entries) {
    const t = Number(e.startedAt)
    if (t < window.start || t >= window.end) continue
    const shown = !hidden.has(e.sourceLabel) && request.filters.every((f) => passes(e, f))
    const visible = shown && (brush === null || (t >= brush.start && t < brush.end))
    const family = modelFamilyOf(e.primaryModel)
    byLabel.set(e.sourceLabel, (byLabel.get(e.sourceLabel) ?? 0) + 1)

    const day = strip[dayIndex(days, t)]
    if (day !== undefined) {
      day.total += 1
      if (shown) {
        day.shown += 1
        day.families.set(family, (day.families.get(family) ?? 0) + 1)
      }
    }

    let g = galaxies.get(e.projectId)
    if (g === undefined) {
      g = { total: 0, shown: 0, runs: [] }
      galaxies.set(e.projectId, g)
    }
    g.total += 1
    g.runs.push({ row: indexRowOf(e), visible })
    if (!visible) continue
    g.shown += 1
    visibleRuns += 1
    visibleTokens += e.tokensTotal
    costs.push(e.costEstimate)
    const bucket = families.get(family) ?? { models: new Set<string>(), count: 0 }
    bucket.models.add(e.primaryModel)
    bucket.count += 1
    families.set(family, bucket)
  }

  const projects = new Map(inputs.projects.map((p) => [p.id, p]))
  const projectGalaxies: ProjectGalaxy[] = []
  for (const [id, g] of galaxies) {
    const project = projects.get(id)
    if (project === undefined) continue
    g.runs.sort((a, b) => b.row.startedAt - a.row.startedAt || (a.row.runId < b.row.runId ? -1 : 1))
    projectGalaxies.push({ project, visibleRuns: g.shown, totalRuns: g.total, runs: g.runs })
  }
  projectGalaxies.sort((a, b) => b.totalRuns - a.totalRuns || (a.project.id < b.project.id ? -1 : 1))

  const groups = new Map<string, { sourceIds: Source['id'][]; status: Source['status'] }>()
  for (const s of inputs.sources) {
    const g = groups.get(s.label)
    if (g === undefined) groups.set(s.label, { sourceIds: [s.id], status: s.status })
    else {
      g.sourceIds.push(s.id)
      g.status = worstOf(g.status, s.status)
    }
  }
  const sourceGroups: SourceGroup[] = [...groups]
    .map(([label, g]) => ({ label, enabled: !hidden.has(label), runCount: byLabel.get(label) ?? 0, sourceIds: g.sourceIds, status: g.status }))
    .sort((a, b) => b.runCount - a.runCount || (a.label < b.label ? -1 : 1))

  const modelBuckets: ModelShare[] = [...families]
    .map(([family, b]) => ({ family, models: [...b.models].sort(), runCount: b.count, sharePercent: share(b.count, visibleRuns) }))
    .sort((a, b) => b.runCount - a.runCount || (a.family < b.family ? -1 : 1))

  const dailyStrip: DailyStripCount[] = days.map((date, i) => {
    const d = strip[i] ?? { total: 0, shown: 0, families: new Map<string, number>() }
    return {
      date: at(date),
      totalRuns: d.total,
      visibleRuns: d.shown,
      runsByFamily: [...d.families].map(([family, count]) => ({ family, count })).sort((a, b) => b.count - a.count || (a.family < b.family ? -1 : 1)),
    }
  })

  return {
    ok: true,
    value: {
      range: request.range,
      window,
      brushRange: brush,
      visibleCostEstimate: sumCostEstimates(costs),
      visibleTokens,
      modelBuckets,
      sourceGroups,
      projectGalaxies,
      dailyStrip,
    },
  }
}

/** The cache key of a request: the same request at the same index version gives the same reply. */
export const indexViewKey = (request: IndexViewRequest): string => JSON.stringify(request)
