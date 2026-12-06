// The river's squeezed time axis.
//
// Left to right is clock time, except that each idle gap the package found (`RunRecord.idleGaps`,
// each longer than the run's threshold G) collapses to a 26 px break. The active stretches between
// the breaks share the rest of the width in proportion to their length. Positions live in `u`,
// 0 to 1 along the squeezed axis, as `ViewSpan` does; zoom and pan pick a span of `u`,
// so a break widens with zoom like everything else.
//
// The gaps come from the package rather than being found again; `tOfX` is an exact inverse, and
// lookups use binary search.

/** A break's width on the unzoomed axis: a 26 px zigzag. */
export const BREAK_PX = 26

export interface Stretch {
  readonly t0: number
  readonly t1: number
  readonly u0: number
  readonly u1: number
}

export interface SqueezedAxis {
  readonly start: number
  readonly end: number
  /** The active stretches, in time order; the breaks sit between them. */
  readonly stretches: readonly Stretch[]
  readonly breaks: readonly Stretch[]
}

export interface Gap {
  readonly startedAt: number
  readonly endedAt: number
}

/**
 * The axis for a run from `start` to `end` drawn `width` px wide unzoomed. Gaps are clipped to
 * the run, sorted and merged. When the breaks would take more than half the width, each one
 * narrows so they take half.
 */
export function squeezedAxis(start: number, end: number, gaps: readonly Gap[], width: number): SqueezedAxis {
  const t1 = Math.max(start, end)
  const cut: [number, number][] = []
  for (const g of [...gaps].sort((a, b) => a.startedAt - b.startedAt)) {
    const a = Math.max(start, g.startedAt)
    const b = Math.min(t1, g.endedAt)
    if (b <= a) continue
    const last = cut.at(-1)
    if (last !== undefined && a <= last[1]) last[1] = Math.max(last[1], b)
    else cut.push([a, b])
  }
  const spans: [number, number][] = []
  let t = start
  for (const [a, b] of cut) {
    spans.push([t, a])
    t = b
  }
  spans.push([t, t1])
  const w = Math.max(1, width)
  const breakU = cut.length === 0 ? 0 : Math.min(BREAK_PX / w, 0.5 / cut.length)
  const activeU = 1 - breakU * cut.length
  const activeMs = spans.reduce((n, [a, b]) => n + (b - a), 0)
  // A run of one instant still needs a width per stretch: share it evenly.
  const share = (a: number, b: number): number => (activeMs > 0 ? ((b - a) / activeMs) * activeU : activeU / spans.length)
  const stretches: Stretch[] = []
  const breaks: Stretch[] = []
  let u = 0
  for (const [i, [a, b]] of spans.entries()) {
    const u1 = u + share(a, b)
    stretches.push({ t0: a, t1: b, u0: u, u1 })
    u = u1
    const gap = cut[i]
    if (gap !== undefined) {
      breaks.push({ t0: gap[0], t1: gap[1], u0: u, u1: u + breakU })
      u += breakU
    }
  }
  return { start, end: t1, stretches, breaks }
}

/** The last item whose `key` is at or before `x`, by binary search; the first when none is. */
function lastAtOrBefore<T>(items: readonly T[], x: number, key: (item: T) => number): T | undefined {
  let lo = 0
  let hi = items.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    const item = items[mid]
    if (item !== undefined && key(item) <= x) lo = mid
    else hi = mid - 1
  }
  return items[lo]
}

const along = (x: number, a: number, b: number, ua: number, ub: number): number => (b > a ? ua + ((Math.min(b, Math.max(a, x)) - a) / (b - a)) * (ub - ua) : ua)

/** A time's place on the axis, 0 to 1. A time inside a break sits at the break's middle. */
export function uOf(axis: SqueezedAxis, t: number): number {
  const s = lastAtOrBefore(axis.stretches, t, (x) => x.t0)
  if (s === undefined) return 0
  if (t <= s.t1) return along(t, s.t0, s.t1, s.u0, s.u1)
  const b = lastAtOrBefore(axis.breaks, t, (x) => x.t0)
  return b !== undefined && t >= b.t0 && t < b.t1 ? (b.u0 + b.u1) / 2 : s.u1
}

/** The time at a place on the axis. A place inside a break gives the break's start: nothing happened in it. */
export function tOf(axis: SqueezedAxis, u: number): number {
  const s = lastAtOrBefore(axis.stretches, u, (x) => x.u0)
  if (s === undefined) return axis.start
  if (u <= s.u1) return along(u, s.u0, s.u1, s.t0, s.t1)
  return s.t1
}

/** The span of `u` in view. */
export interface ViewSpan {
  readonly startU: number
  readonly endU: number
}

export const WHOLE: ViewSpan = { startU: 0, endU: 1 }

/** A place on the axis in px across a plot `width` px wide, for the span in view. */
/** A span narrower than this is treated as this wide, so no view divides by zero. */
const MIN_SPAN = 1e-9

const spanOf = (view: ViewSpan): number => Math.max(MIN_SPAN, view.endU - view.startU)

export const xOfU = (u: number, view: ViewSpan, width: number): number => ((u - view.startU) / spanOf(view)) * width

export const uOfX = (x: number, view: ViewSpan, width: number): number => view.startU + (x / Math.max(1, width)) * spanOf(view)

/** Zooms by `factor` (above 1 zooms in) about `anchorU`, keeping the span inside [0, 1]. */
export function zoomed(view: ViewSpan, anchorU: number, factor: number, minSpan = 1e-6): ViewSpan {
  // A factor of zero or less, or not a number, leaves the view as it is.
  if (!(factor > 0)) return view
  const span = Math.min(1, Math.max(minSpan, spanOf(view) / factor))
  const at = (anchorU - view.startU) / spanOf(view)
  return clamped(anchorU - at * span, span)
}

/** Pans by `du` along the axis, keeping the span inside [0, 1]. */
export const panned = (view: ViewSpan, du: number): ViewSpan => clamped(view.startU + du, view.endU - view.startU)

function clamped(startU: number, span: number): ViewSpan {
  const s = Math.min(1 - span, Math.max(0, startU))
  return { startU: s, endU: s + span }
}

/** What a dot's tokens weigh against: a short run's steps are smaller. */
const TOKENS_AT = { short: 2500, long: 24000 } as const

/** A step with unmeasured tokens draws at this radius, never hidden. */
export const UNMEASURED_RADIUS = 2.5

/**
 * A step dot's radius in px: the log of its tokens, clamped to 2 to 7 px, scaled with zoom.
 * `tokens` is `null` when the step's tokens are unmeasured.
 */
export function dotRadius(tokens: number | null, mode: 'short' | 'long', view: ViewSpan): number {
  if (tokens === null) return UNMEASURED_RADIUS
  const base = Math.max(2, Math.min(7, 1.2 + 1.3 * Math.log10(Math.max(1, tokens) / TOKENS_AT[mode])))
  const zoom = Math.min(1.6, Math.max(0.55, Math.sqrt(1 / (view.endU - view.startU)) * (mode === 'short' ? 1 : 0.45)))
  return base * zoom
}
