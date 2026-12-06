/**
 * **Codex's plan windows, read off a print of its rate limits.**
 *
 * Codex writes `rate_limits` into its session files: a five-hour window and a
 * seven-day window, each with a `used_percent` and a `resets_at` in epoch
 * seconds. `./codex-sessions.ts` reads the newest one into a `CodexUsagePrint`.
 * This file says what that print means: the tighter of the live windows, the
 * week on its own, and every window it named.
 *
 * Lifted from two files:
 *
 * - `orrery/packages/deciding/src/pool-budget.ts`: `CodexUsagePrint`,
 *   `codexWindowPercent` and `codexWeekOf`. The pool checks (`overPoolBudget`,
 *   `poolHeadroom`, `readingForPool`, `readerKindForPool`, `codexPoolReading`,
 *   `HAS_WINDOW_READER`) and their `config.js` and `pool-reader.js` imports
 *   stay behind: they decide whether a pool may run, and Runs only reads.
 * - `orrery/apps/daemon/src/codex-budget.ts`: `CodexBudgetReading` and
 *   `codexBudgetOf`. `codexBudgetReader`, which wrapped a read in a clock and
 *   a catch, stays behind.
 *
 * Changed in the lift:
 *
 * - **A missing reading is a value.** The print was `{ reading: null }` and the
 *   answers were `null` or `{ percent: null }`. Each is now a variant:
 *   `unavailable` with a reason, or `reset` for a print whose windows have
 *   all turned over. Nothing reads as 0 and nothing reads as `null`.
 * - **A figure is a `SpentShare`.** It may pass 100, as an overspent account
 *   prints. A negative or non-finite figure is no figure.
 * - **Every window is surfaced.** `codexWeekOf` reads only `window_minutes`
 *   of 10080, and a 43200-minute window was dropped
 *   without a word. `codexWindowsOf` returns each window the print named,
 *   with a label such as `5h`, `7d` or `30d`.
 * - **A reset already in milliseconds is not multiplied again.** A
 *   `resets_at` past 10^11 cannot be seconds (that is the year 5138), so it
 *   is read as milliseconds.
 *
 * Pure: no Node API, no clock. It typechecks with `"types": []`.
 */

import type { Instant, SpentShare } from './primitives.js'
import { instant, spentShare } from './primitives.js'

/* ----------------------------------------------------------------- print -- */

/** One window as Codex printed it. The keys are Codex's own. */
export interface CodexWindowPrint {
  readonly used_percent?: number
  /** Set by the reader: the window's `resets_at` is at or before the moment it read. */
  readonly reset?: boolean
  readonly window_minutes?: number
  /** Epoch **seconds** at which the window next turns over. */
  readonly resets_at?: number
}

/**
 * The newest windowed reading, or why there is none. `readAt` is the moment
 * of the event that carried it, not the moment it was read.
 */
export type CodexUsagePrint =
  | {
      readonly kind: 'read'
      readonly readAt: Instant
      readonly windows: readonly CodexWindowPrint[]
    }
  | { readonly kind: 'unavailable'; readonly why: string }

/* --------------------------------------------------------------- figures -- */

/** A figure is a finite, non-negative number. Anything else was not measured. */
const figureOf = (w: CodexWindowPrint): SpentShare | null => {
  const v = w.used_percent
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? spentShare(v) : null
}

/**
 * **`resets_at` is epoch seconds and an `Instant` is epoch milliseconds.**
 * The thousand is applied here. A value past 10^11 is already milliseconds
 * and is taken as it is. `null` when there is no finite value: nobody read a
 * reset, which is not the same as a window that has none.
 */
export function resetInstantOf(resetsAt: number | undefined): Instant | null {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt < 0) return null
  return instant(Math.round(resetsAt >= MS_THRESHOLD ? resetsAt : resetsAt * 1000))
}

const MS_THRESHOLD = 1e11

/* ------------------------------------------------------- tightest window -- */

/**
 * The tighter of the live windows, as a share spent.
 *
 * - `spent`: the highest figure across the windows that have not reset.
 * - `reset`: every window the print named has reset. Nothing is spent, and
 *   that is a reading.
 * - `unavailable`: the print named no window with a figure, or there was no
 *   print. Nothing was measured, which is not the same as nothing spent.
 */
export type CodexPercent =
  | { readonly kind: 'spent'; readonly percent: SpentShare }
  | { readonly kind: 'reset' }
  | { readonly kind: 'unavailable'; readonly why: string }

/**
 * **A Codex account spends against two clocks, and it has room only while it
 * is under both.**
 *
 * Reading the five-hour window alone went wrong on the night of 23 September:
 * that window stood at 11% while the seven-day window stood at **95%**, and
 * the reader reported 11. So the reading is the **highest** figure across the
 * live windows. Two windows of one account disagree by being at different
 * points of their cycles, and the tighter one is the one that stops the work.
 *
 * An account can overspend, and Codex then prints a figure over 100. Refusing
 * it, or clamping it to 100, would lose how far past the whole it was, so it
 * reads as printed.
 */
export function codexWindowPercent(print: CodexUsagePrint): CodexPercent {
  if (print.kind === 'unavailable') return print

  const windows = print.windows
  if (windows.length === 0) return { kind: 'unavailable', why: 'the reading named no window' }

  let highest: SpentShare | null = null
  for (const w of windows) {
    if (w.reset === true) continue
    const figure = figureOf(w)
    if (figure !== null && (highest === null || figure > highest)) highest = figure
  }
  if (highest !== null) return { kind: 'spent', percent: highest }

  /**
   * Every window it named has reset. Nothing is spent, but only if it named
   * one at all. A print whose windows carry no figure has said nothing, and a
   * nothing read as zero is room nobody measured.
   */
  return windows.some((w) => w.reset === true)
    ? { kind: 'reset' }
    : { kind: 'unavailable', why: 'no window in the reading carried a figure' }
}

/* --------------------------------------------------------------- windows -- */

/** One window out of a print, with its length kept and named. */
export interface CodexWindowReading {
  /** `5h`, `7d`, `30d`, or `<n>m` for a length that is not whole hours. `unknown` without one. */
  readonly window: string
  readonly windowMinutes: number | null
  readonly used: SpentShare
  readonly resetAt: Instant | null
  /** `false` once the window has turned over: its figure is history, not spend. */
  readonly live: boolean
}

/** `300` → `5h`, `10080` → `7d`, `43200` → `30d`, `90` → `90m`. */
export function windowLabel(minutes: number): string {
  if (minutes > 0 && minutes % 1440 === 0) return `${String(minutes / 1440)}d`
  if (minutes > 0 && minutes % 60 === 0) return `${String(minutes / 60)}h`
  return `${String(minutes)}m`
}

/**
 * Every window the print named that carried a figure, in print order. A
 * window of a length this file has never seen comes back like any other:
 * nothing here knows which lengths Codex may use next.
 */
export function codexWindowsOf(print: CodexUsagePrint): readonly CodexWindowReading[] {
  if (print.kind === 'unavailable') return []
  const out: CodexWindowReading[] = []
  for (const w of print.windows) {
    const used = figureOf(w)
    if (used === null) continue
    const minutes = w.window_minutes
    const known = typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0
    out.push({
      window: known ? windowLabel(minutes) : 'unknown',
      windowMinutes: known ? minutes : null,
      used,
      resetAt: resetInstantOf(w.resets_at),
      live: w.reset !== true,
    })
  }
  return out
}

/* ------------------------------------------------------------------ week -- */

export const SEVEN_DAYS_MIN = 7 * 24 * 60

/**
 * The seven-day window, or why there is none. `weekResetsAt` is `null` when
 * the window carried no `resets_at`.
 */
export type CodexWeek =
  | { readonly kind: 'read'; readonly week: SpentShare; readonly weekResetsAt: Instant | null }
  | { readonly kind: 'unavailable'; readonly why: string }

/**
 * **The live seven-day window.** Kept beside `codexWindowsOf` because the week
 * is the window a plan is paced against. A print with no live seven-day
 * window with a figure answers `unavailable`.
 */
export function codexWeekOf(print: CodexUsagePrint): CodexWeek {
  if (print.kind === 'unavailable') return print
  const w = print.windows.find((x) => x.window_minutes === SEVEN_DAYS_MIN && x.reset !== true)
  const week = w === undefined ? null : figureOf(w)
  if (w === undefined || week === null) {
    return { kind: 'unavailable', why: 'the reading named no live seven-day window with a figure' }
  }
  return { kind: 'read', week, weekResetsAt: resetInstantOf(w.resets_at) }
}

/* ---------------------------------------------------------------- budget -- */

/**
 * One Codex reading, normalized: the tighter window, the week, and every
 * window the print named. `reset` carries no week, because a week that has
 * reset is not live.
 */
export type CodexBudgetReading =
  | {
      readonly kind: 'spent'
      readonly percent: SpentShare
      readonly readAt: Instant
      readonly week: CodexWeek
      readonly windows: readonly CodexWindowReading[]
    }
  | {
      readonly kind: 'reset'
      readonly readAt: Instant
      readonly windows: readonly CodexWindowReading[]
    }
  | { readonly kind: 'unavailable'; readonly why: string }

export function codexBudgetOf(print: CodexUsagePrint): CodexBudgetReading {
  if (print.kind === 'unavailable') return print
  const tightest = codexWindowPercent(print)
  if (tightest.kind === 'unavailable') return tightest

  const windows = codexWindowsOf(print)
  if (tightest.kind === 'reset') return { kind: 'reset', readAt: print.readAt, windows }
  return {
    kind: 'spent',
    percent: tightest.percent,
    readAt: print.readAt,
    week: codexWeekOf(print),
    windows,
  }
}
