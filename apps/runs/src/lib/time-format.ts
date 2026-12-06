// Durations and date spans as the record page writes them: `wall 1h 12m`, `active 41m`,
// `Waits 2 · 1m 36s`, `wall 15d 6h`, and `Nov 20 21:39–22:51` or `Nov 6 → Nov 21`.
// Each figure keeps two units at most, and a zero second unit drops.
// A figure that is not a number reads `—`, as a missing figure does elsewhere.

const SEC = 1_000
const MIN = 60 * SEC
const HOUR = 60 * MIN

/** What a duration or date reads when its number is missing or not finite. */
const NONE = '—'

/** `0s`, `24s`, `1m 36s`, `41m`, `1h 12m`, `22h`, `15d 6h`; `—` for NaN or an infinity. */
export function durationText(ms: number): string {
  if (!Number.isFinite(ms)) return NONE
  const n = Math.max(0, ms)
  const s = Math.round(n / SEC)
  if (s < 60) return `${String(s)}s`
  if (s < 3600) {
    const rest = s % 60
    return rest === 0 ? `${String(Math.floor(s / 60))}m` : `${String(Math.floor(s / 60))}m ${String(rest)}s`
  }
  const m = Math.round(n / MIN)
  if (m < 24 * 60) {
    const rest = m % 60
    return rest === 0 ? `${String(Math.floor(m / 60))}h` : `${String(Math.floor(m / 60))}h ${String(rest)}m`
  }
  const h = Math.round(n / HOUR)
  const rest = h % 24
  return rest === 0 ? `${String(Math.floor(h / 24))}d` : `${String(Math.floor(h / 24))}d ${String(rest)}h`
}

/** The calendar day of an instant in a zone: its year, and `YYYY-MM-DD` to compare days by. */
function calendarDay(at: number, timeZone: string): { readonly year: string; readonly key: string } {
  const parts = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone }).formatToParts(at)
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? ''
  const year = part('year')
  return { year, key: `${year}-${part('month')}-${part('day')}` }
}

/**
 * `Nov 20 21:39–22:51` inside one calendar day of the zone; `Nov 6 → Nov 21` across days.
 * When either end falls outside `now`'s year, both dates carry their year: `Nov 20, 2025 21:39–22:51`,
 * `Dec 30, 2025 → Jan 2, 2026`. `—` when either end is not a number.
 */
export function dateSpanText(
  startedAt: number,
  endedAt: number,
  timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone,
  now: number = Date.now(),
): string {
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt)) return NONE
  const first = calendarDay(startedAt, timeZone)
  const last = calendarDay(endedAt, timeZone)
  const thisYear = calendarDay(now, timeZone).year
  const withYear = first.year !== thisYear || last.year !== thisYear
  const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}), timeZone })
  if (first.key === last.key) {
    const clock = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone })
    return `${day.format(startedAt)} ${clock.format(startedAt)}–${clock.format(endedAt)}`
  }
  return `${day.format(startedAt)} → ${day.format(endedAt)}`
}

/** `164`, `2,210`. */
export const countText = (n: number): string => n.toLocaleString('en-US')

/** `2 · 1m 36s`, as the Waits cell reads. */
export const waitsText = (count: number, totalMs: number): string => `${countText(count)} · ${durationText(totalMs)}`
