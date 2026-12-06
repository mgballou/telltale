// The day strip's arithmetic: where each day's column and dots go, which
// days get a date tick, the caption, and how the brush moves between days on the strip and
// instants in a `getIndexView` request. Pure, so the tests can drive it without a canvas.
//
// The brush lives in two shapes:
// - on the strip, a `DaySpan`: the first and last picked column, by index;
// - in the Index, a `DayPick`: the first and last picked local day, by its start. A pick survives
//   a new reply whose window has moved (a later `asOf` past midnight, a `24h` window sliding).
// Each request turns the pick into instants, from the first day's start to the end of the last,
// cut to the range's window, so the reader never sees a brush outside it: a whole-day brush
// never fits inside `24h` uncut.

import { instant } from 'agent-logs'

import type { DailyStripCount, DateRangeValue, TimeRangeKey } from '../reader/api'
import { dayIndex, nextDayStart, windowOf } from '../reader/index-view'

/** The busiest day's column holds this many dots; quieter days hold fewer. */
export const DOTS_MAX = 12
export const DOT_RADIUS_PX = 1.4
export const DOT_STEP_PX = 3.3

/** Runs per dot, so the busiest day fits: `max(1, ceil(maxCount / 12))`. The strip never says it. */
export const runsPerDot = (maxCount: number): number => Math.max(1, Math.ceil(maxCount / DOTS_MAX))

/** Picked columns, first and last inclusive. */
export interface DaySpan {
  readonly first: number
  readonly last: number
}

/** Picked local days by their starts (epoch ms), first and last inclusive. */
export interface DayPick {
  readonly firstDay: number
  readonly lastDay: number
}

/* ------------------------------------------------------------- geometry -- */

export interface StripGeometry {
  readonly width: number
  readonly height: number
  /** The left edge of the first column and the right edge of the last. */
  readonly plotLeft: number
  readonly plotRight: number
  readonly cellWidth: number
  readonly frameTop: number
  readonly frameBottom: number
  /** The center of each column's lowest dot. */
  readonly dotBase: number
  readonly labelBaseline: number
}

const PAD_LEFT_PX = 14
const PAD_RIGHT_PX = 20
const FRAME_TOP_PX = 6
const FRAME_BOTTOM_GAP_PX = 21

export function geometryOf(width: number, height: number, days: number): StripGeometry {
  const plotLeft = PAD_LEFT_PX
  const plotRight = Math.max(plotLeft, width - PAD_RIGHT_PX)
  const frameBottom = Math.max(FRAME_TOP_PX + DOTS_MAX * DOT_STEP_PX, height - FRAME_BOTTOM_GAP_PX)
  return {
    width,
    height,
    plotLeft,
    plotRight,
    cellWidth: days > 0 ? (plotRight - plotLeft) / days : 0,
    frameTop: FRAME_TOP_PX,
    frameBottom,
    dotBase: frameBottom - 5,
    labelBaseline: height - 5,
  }
}

/** The center of column `i`. */
export const columnX = (g: StripGeometry, i: number): number => g.plotLeft + (i + 0.5) * g.cellWidth

/** The edge before column `i`; `edgeX(g, days)` is the right edge of the last. */
export const edgeX = (g: StripGeometry, i: number): number => g.plotLeft + i * g.cellWidth

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

/** The column under `x`, clamped to the strip. */
export function columnAt(g: StripGeometry, x: number, days: number): number {
  if (days <= 0 || g.cellWidth <= 0) return 0
  return clamp(Math.floor((x - g.plotLeft) / g.cellWidth), 0, days - 1)
}

/** The edge nearest `x`, from 0 (before the first column) to `days` (after the last). */
export function edgeAt(g: StripGeometry, x: number, days: number): number {
  if (days <= 0 || g.cellWidth <= 0) return 0
  return clamp(Math.round((x - g.plotLeft) / g.cellWidth), 0, days)
}

/* ---------------------------------------------------------------- stacks -- */

/** Families in one order for every column: the most runs across the strip first, so a family keeps its place in each stack. */
export function familyOrder(days: readonly DailyStripCount[]): string[] {
  const totals = new Map<string, number>()
  for (const d of days) for (const f of d.runsByFamily) totals.set(f.family, (totals.get(f.family) ?? 0) + f.count)
  return [...totals].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([family]) => family)
}

/**
 * One column's dots from the bottom up: a family per dot, or null for a gray dot (a run a source
 * or filter hides). The runs line up family by family in `order`, the hidden ones last, and dot
 * `j` wears the color of run `j * per`.
 */
export function columnDots(day: DailyStripCount, per: number, order: readonly string[]): (string | null)[] {
  const counts = new Map(day.runsByFamily.map((f) => [f.family, f.count]))
  const runs: { family: string | null; count: number }[] = order.filter((f) => counts.has(f)).map((f) => ({ family: f, count: counts.get(f) ?? 0 }))
  // A family the order does not know (it should know them all) still gets drawn.
  for (const f of day.runsByFamily) if (!order.includes(f.family)) runs.push({ family: f.family, count: f.count })
  runs.push({ family: null, count: Math.max(0, day.totalRuns - day.visibleRuns) })
  const dots: (string | null)[] = []
  const n = Math.ceil(day.totalRuns / per)
  let k = 0
  let seen = 0
  for (let j = 0; j < n; j += 1) {
    const run = j * per
    while (k < runs.length - 1 && run >= seen + (runs[k]?.count ?? 0)) {
      seen += runs[k]?.count ?? 0
      k += 1
    }
    dots.push(runs[k]?.family ?? null)
  }
  return dots
}

/* ----------------------------------------------------------------- ticks -- */

/**
 * Five date ticks where they fit: the first day, then every `round((n - 1) / 4)` days, and the
 * last. On 30 days that is weekly (Oct 23, Oct 30, Nov 6, Nov 13, Nov 21). A tick
 * closer to the last than half a step is dropped, and short ranges get one per day.
 */
export function tickIndices(days: number): number[] {
  if (days <= 0) return []
  const last = days - 1
  const step = Math.max(1, Math.round(last / 4))
  const ticks: number[] = []
  for (let k = 0; k < 4; k += 1) {
    const i = k * step
    if (i < last && last - i >= step / 2) ticks.push(i)
  }
  ticks.push(last)
  return [...new Set(ticks)]
}

/* -------------------------------------------------------------- captions -- */

const formats = new Map<string, Intl.DateTimeFormat>()
function format(timeZone: string, withYear: boolean): Intl.DateTimeFormat {
  const key = `${timeZone} ${withYear ? 'y' : ''}`
  let f = formats.get(key)
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}) })
    formats.set(key, f)
  }
  return f
}

const yearOf = (timeZone: string, t: number): string => new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(t)

/** `Oct 23`, or `Oct 23, 2025` when `withYear`. */
export const dayText = (timeZone: string, t: number, withYear = false): string => format(timeZone, withYear).format(t)

/** True when the strip's days fall in more than one year: then every label carries its year. */
export function spansYears(days: readonly DailyStripCount[], timeZone: string): boolean {
  const first = days[0]
  const last = days.at(-1)
  return first !== undefined && last !== undefined && yearOf(timeZone, first.date) !== yearOf(timeZone, last.date)
}

/** The caption's dates: `Oct 23 to Nov 21, 2026`; one day reads `Nov 21, 2026`; no days, nothing. */
export function captionOf(days: readonly DailyStripCount[], timeZone: string): string {
  const first = days[0]
  const last = days.at(-1)
  if (first === undefined || last === undefined) return ''
  if (days.length === 1) return dayText(timeZone, first.date, true)
  return `${dayText(timeZone, first.date, spansYears(days, timeZone))} to ${dayText(timeZone, last.date, true)}`
}

/* ----------------------------------------------------------------- brush -- */

/** The reply's brush as columns; null when there is none (the whole window). */
export function spanOfBrush(days: readonly DailyStripCount[], brush: DateRangeValue | null): DaySpan | null {
  if (brush === null || days.length === 0) return null
  const starts = days.map((d) => Number(d.date))
  const first = Math.max(0, dayIndex(starts, Number(brush.start)))
  const last = Math.max(first, dayIndex(starts, Number(brush.end) - 1))
  return { first, last: Math.min(last, days.length - 1) }
}

/** Columns as days to keep in the Index; null when the span is every day, which is no brush. */
export function pickOfSpan(days: readonly DailyStripCount[], span: DaySpan | null): DayPick | null {
  if (span === null) return null
  if (span.first <= 0 && span.last >= days.length - 1) return null
  const first = days[span.first]
  const last = days[span.last]
  if (first === undefined || last === undefined) return null
  return { firstDay: Number(first.date), lastDay: Number(last.date) }
}

/**
 * The request's brush for a pick: from the first day's start to the end of the last, cut to the
 * window `range` has at `asOf`. Null when nothing is left of it. `all` is not cut here: its window
 * starts at the earliest run, which only the reader knows, and it only grows.
 */
export function brushForRequest(pick: DayPick | null, range: TimeRangeKey, asOf: number, timeZone: string): DateRangeValue | null {
  if (pick === null) return null
  let start = pick.firstDay
  let end = nextDayStart(timeZone, pick.lastDay)
  if (range !== 'all') {
    const window = windowOf(range, asOf, timeZone, null, null)
    start = Math.max(start, Number(window.start))
    end = Math.min(end, Number(window.end))
  }
  return start < end ? { start: instant(start), end: instant(end) } : null
}

/** One column further left or right for a handle, never past the other handle or the strip's ends. */
export function nudge(span: DaySpan, handle: 'start' | 'end', by: number, days: number): DaySpan {
  if (handle === 'start') return { first: clamp(span.first + by, 0, span.last), last: span.last }
  return { first: span.first, last: clamp(span.last + by, span.first, days - 1) }
}
