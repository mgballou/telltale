import type { Instant } from './primitives.js'
import { instant } from './primitives.js'

/**
 * **What `codex_usage.py --json` prints, as much of it as this has to read.**
 *
 * Structural, because the usage script is the agent repo's and this package
 * may not reach into it.
 */
export interface CodexUsagePrint {
  readonly reading?: unknown
  readonly windows?: readonly {
    readonly used_percent?: number
    readonly reset?: boolean
    readonly window_minutes?: number
    /** Epoch **seconds** at which the window next turns over. */
    readonly resets_at?: number
  }[]
}

/**
 * **A Codex account spends against two clocks, and it has room only while it
 * is under both.**
 *
 * Reading the five-hour window alone went wrong on the night of 23 September:
 * that window stood at 11% while the seven-day window stood at **95%**. The
 * reading is the **highest** figure across the windows, because two
 * instruments measuring one account disagree by being at different points of
 * their cycles, and the tighter one is the one that stops the work.
 *
 * `null` is *no usable reading* — the script printed none, or named no window.
 * `{ percent: null }` is *read, and the windows have all reset*, which is a
 * reading that means nothing is spent. The two are not the same.
 */
export function codexWindowPercent(data: CodexUsagePrint): { percent: number | null } | null {
  if (data.reading === null) return null

  const windows = data.windows ?? []
  if (windows.length === 0) return null

  const live = windows.filter((w) => w.reset !== true && typeof w.used_percent === 'number')
  if (live.length === 0) {
    /**
     * Every window it named has reset. Nothing is spent — but only if it named
     * one with a figure at all; a print whose windows carry no `used_percent`
     * has said nothing, and a nothing read as zero is room nobody measured.
     */
    return windows.some((w) => w.reset === true) ? { percent: null } : null
  }

  /**
   * An account can overspend, and the script then prints a `used_percent` over
   * 100. `percent()` refused that, the read became `null`, and the pool kept
   * whatever it had read last — under its ceiling, for the one account that
   * was furthest past it. Clamping it to 100 kept the refusal and lost how far
   * past the whole it was. It is a spent share, so it reads as printed.
   */
  return { percent: Math.max(...live.map((w) => w.used_percent ?? 0)) }
}

/**
 * **A Codex account's seven-day window, as the pace reads it.** `null` when the
 * print names no live seven-day window with a figure. `weekResetsAt` is `null`
 * when the window has no `resets_at`; the pace is then not counted and the pool
 * reads as `codexWindowPercent` says.
 */
export function codexWeekOf(
  data: CodexUsagePrint,
): { readonly week: number; readonly weekResetsAt: Instant | null } | null {
  const w = (data.windows ?? []).find(
    (x) => x.window_minutes === SEVEN_DAYS_MIN && x.reset !== true,
  )
  if (w === undefined || typeof w.used_percent !== 'number') return null
  const at = w.resets_at
  return {
    week: w.used_percent,
    weekResetsAt: typeof at === 'number' && Number.isFinite(at) ? instant(at * 1000) : null,
  }
}

const SEVEN_DAYS_MIN = 7 * 24 * 60

export interface CodexBudgetReading {
  readonly percent: number | null
  readonly readAt?: Instant | null
  readonly week?: number
  readonly weekResetsAt?: Instant | null
}

/** Normalize Codex's usage print with the window rules above. */
export function codexBudgetOf(
  print: CodexUsagePrint & { readonly readAt?: Instant | null },
): CodexBudgetReading | null {
  const window = codexWindowPercent(print)
  if (window === null) return null
  const week = codexWeekOf(print)
  return {
    percent: window.percent,
    ...(print.readAt === undefined ? {} : { readAt: print.readAt }),
    ...(week ?? {}),
  }
}

export type CodexWindowKind = 'five-hour' | 'seven-day' | 'other'

export interface CodexWindow {
  readonly minutes: number | null
  readonly kind: CodexWindowKind
  readonly used: number
  readonly resetsAt: Instant | null
}

/** Surface every live window with a numeric usage figure, including unfamiliar lengths. */
export function codexWindowsOf(print: CodexUsagePrint): CodexWindow[] {
  return (print.windows ?? [])
    .filter((window) => window.reset !== true && typeof window.used_percent === 'number')
    .map((window) => {
      const minutes = typeof window.window_minutes === 'number' ? window.window_minutes : null
      const at = window.resets_at
      return {
        minutes,
        kind:
          minutes === 300 ? 'five-hour' : minutes === SEVEN_DAYS_MIN ? 'seven-day' : 'other',
        used: window.used_percent ?? 0,
        resetsAt: typeof at === 'number' && Number.isFinite(at) ? instant(at * 1000) : null,
      }
    })
}
