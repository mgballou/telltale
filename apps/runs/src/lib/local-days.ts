// Local calendar days and range windows in an IANA time zone. Pure: no clock, no disk.

import { instant } from 'agent-logs'
import type { Instant } from 'agent-logs'

import type { DateRangeValue, TimeRangeKey } from '../reader/api'

const DAY = 86_400_000
const HOUR = 3_600_000
const at = (ms: number): Instant => instant(Math.max(0, ms))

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

interface Wall {
  readonly y: number
  readonly m: number
  readonly d: number
  readonly h: number
  readonly mi: number
  readonly s: number
}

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

export function knownZone(timeZone: string): boolean {
  try {
    formatOf(timeZone)
    return true
  } catch {
    return false
  }
}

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
