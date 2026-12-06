/**
 * Time-axis helpers for run assembly: activity spans, idle gaps, sub-agent
 * lanes and hour groups.
 *
 * Pure: no Node built-ins, no clock reads.
 */

import type { Duration, Instant, SessionId } from '../primitives.js'
import { duration, instant, mins } from '../primitives.js'

/** The smallest idle threshold `G` can be (`idleThreshold`): a gap this short is never idle. */
const NEVER_IDLE = mins(10)

/** How many raw spans to hold before merging them. Keeps memory flat on long runs. */
const COMPACT_AT = 512

export interface Span {
  readonly start: number
  readonly end: number
}

/** Sorts and merges spans, joining any two whose gap is at most `bridge` ms. */
export function mergeSpans(spans: readonly Span[], bridge: number): Span[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: Span[] = []
  let current: { start: number; end: number } | null = null
  for (const span of sorted) {
    if (current === null) {
      current = { start: span.start, end: span.end }
    } else if (span.start - current.end <= bridge) {
      current.end = Math.max(current.end, span.end)
    } else {
      merged.push(current)
      current = { start: span.start, end: span.end }
    }
  }
  if (current !== null) merged.push(current)
  return merged
}

/**
 * Activity spans across a run, added in any order. Spans closer than ten
 * minutes merge as they arrive, since no idle threshold is shorter, so a run
 * of thousands of steps holds a handful of spans.
 */
export class ActivitySpans {
  #spans: Span[] = []

  add(start: number, end: number): void {
    this.#spans.push(end >= start ? { start, end } : { start: end, end: start })
    if (this.#spans.length >= COMPACT_AT) this.#spans = mergeSpans(this.#spans, NEVER_IDLE)
  }

  /** The spans so far, merged. */
  merged(): readonly Span[] {
    this.#spans = mergeSpans(this.#spans, NEVER_IDLE)
    return this.#spans
  }
}

export interface IdleSplit {
  /** Busy segments, the first starting at the run's start and the last ending at its end. */
  readonly segments: readonly Span[]
  /** The gaps between segments, each longer than the threshold. */
  readonly idle: readonly Span[]
}

/**
 * Splits `[runStart, runEnd]` into busy segments and idle gaps longer than `threshold`:
 * spans merge across gaps of at most `threshold`,
 * the first segment opens at the run's start and the last closes at its end.
 */
export function splitIdle(
  spans: readonly Span[],
  runStart: number,
  runEnd: number,
  threshold: Duration,
): IdleSplit {
  const clipped = spans
    .map((s) => ({ start: Math.max(s.start, runStart), end: Math.min(s.end, runEnd) }))
    .filter((s) => s.end >= s.start)
  const merged = mergeSpans(clipped, threshold)

  const first = merged[0]
  if (first === undefined) return { segments: [{ start: runStart, end: runEnd }], idle: [] }

  const segments = merged.map((s) => ({ start: s.start, end: s.end }))
  const head = segments[0]
  const tail = segments[segments.length - 1]
  if (head !== undefined) head.start = runStart
  if (tail !== undefined) tail.end = runEnd

  const idle: Span[] = []
  for (let i = 1; i < segments.length; i += 1) {
    const before = segments[i - 1]
    const after = segments[i]
    if (before !== undefined && after !== undefined) idle.push({ start: before.end, end: after.start })
  }
  return { segments, idle }
}

/** Milliseconds of `span` that fall inside `segments`. */
export function overlapWith(span: Span, segments: readonly Span[]): number {
  let total = 0
  for (const seg of segments) {
    const lo = Math.max(span.start, seg.start)
    const hi = Math.min(span.end, seg.end)
    if (hi > lo) total += hi - lo
  }
  return total
}

/* ----------------------------------------------------------------- lanes -- */

const LANE_CLEARANCE = 2 * 60_000

/**
 * River lanes for spans sorted by start: the i-th
 * span goes above (negative) when i is even and below (positive) when odd, in
 * the first lane on that side free for two minutes before it starts.
 */
export function packLanes(spans: readonly Span[]): readonly number[] {
  const up: number[] = []
  const down: number[] = []
  return spans.map((span, i) => {
    const side = i % 2 === 0 ? up : down
    let k = side.findIndex((end) => end < span.start - LANE_CLEARANCE)
    if (k < 0) {
      k = side.length
      side.push(0)
    }
    side[k] = span.end
    return (i % 2 === 0 ? -1 : 1) * (k + 1)
  })
}

/* ----------------------------------------------------------- hour groups -- */

const HOUR = 3_600_000

/** Sub-agents gathered by the hour they started in. */
export interface SubAgentGroup {
  readonly bucketStart: Instant
  readonly startedAt: Instant
  readonly endedAt: Instant
  readonly subAgentCount: number
  readonly stepCount: number
  readonly subAgentIds: readonly SessionId[]
}

export interface GroupMember {
  readonly id: SessionId
  readonly startedAt: Instant
  readonly endedAt: Instant
  readonly stepCount: number
}

/** One group per hour that holds a sub-agent start, in time order. */
export function groupByHour(members: readonly GroupMember[]): readonly SubAgentGroup[] {
  const buckets = new Map<
    number,
    { start: number; end: number; count: number; steps: number; ids: SessionId[] }
  >()
  for (const m of members) {
    const key = Math.floor(m.startedAt / HOUR) * HOUR
    const held = buckets.get(key)
    if (held === undefined) {
      buckets.set(key, {
        start: m.startedAt,
        end: m.endedAt,
        count: 1,
        steps: m.stepCount,
        ids: [m.id],
      })
    } else {
      held.start = Math.min(held.start, m.startedAt)
      held.end = Math.max(held.end, m.endedAt)
      held.count += 1
      held.steps += m.stepCount
      held.ids.push(m.id)
    }
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([key, b]) => ({
      bucketStart: instant(key),
      startedAt: instant(b.start),
      endedAt: instant(b.end),
      subAgentCount: b.count,
      stepCount: b.steps,
      subAgentIds: b.ids,
    }))
}

export const spanDuration = (span: Span): Duration => duration(span.end - span.start)
