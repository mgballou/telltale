/**
 * What a run spent, in dollars, and what it carries when nothing measured it.
 *
 * Lifted from `orrery/packages/deciding/src/calibrate.ts` (3490109)
 * and trimmed. The file is named
 * for what is left in it:
 *
 * - `CalibrationSample`, `spansReset`, `Calibration`, `POINTS_A_FIT_NEEDS` and
 *   `calibrateFrom` stay behind, and with them the `./window.js` import. Runs
 *   prices tokens against `PRICES` and fits no dollars per window point.
 * - `TokenSums` is the one in `pricing.ts`, which had the same five fields
 *   under the name `Usage`.
 * - The `from: 'runner'` spend and `isRunnerSpend` stay behind. They read
 *   Orrery's logs from before usage units, and Runs has none.
 * - A transcript spend must carry its tokens. In Orrery they were optional
 *   for old log lines.
 * - `runnerSpend` covers the three v1 runners, with `'agy'` restored from
 *   helm-core's copy, and it means something narrower here (see below).
 */

import type { TokenSums } from './pricing.js'
import type { Dollars, Instant } from './primitives.js'
import type { RunnerKind } from './runner.js'

/** A runner whose readings, other than its token log, hold no dollars. */
export type RunnerWithoutDollars = Exclude<RunnerKind, 'claude_code'>

/**
 * **`unmeasured` is a value, never a zero.** Two tasks on 20 August recorded
 * $0.00 against $9.42 of real spend because a narrow pane dropped the field
 * and a dropped field read as "spent nothing".
 */
export type Spend =
  | {
      readonly kind: 'measured'
      readonly dollars: Dollars
      /** The run's own log: a Claude transcript, a Codex rollout or an Antigravity transcript. */
      readonly from: 'transcript'
      readonly at: Instant
      /**
       * The tokens `dollars` was priced from, summed over the run's calls and
       * models. Claude Code deletes a transcript after thirty days, so these
       * may outlive the file they came from.
       */
      readonly tokens: TokenSums
    }
  | {
      /** Claude's status line prints a dollar figure and no tokens, so this carries none. */
      readonly kind: 'measured'
      readonly dollars: Dollars
      readonly from: 'pane'
      readonly at: Instant
    }
  | {
      readonly kind: 'unmeasured'
      readonly why: string
      /**
       * Set by `runnerSpend` alone: the runner whose log held no token counts
       * and whose other readings hold no dollars, so a total can say which
       * runner it could not measure. Absent on every other unmeasured spend.
       */
      readonly runner?: RunnerWithoutDollars
    }

export const isMeasured = (s: Spend): s is Extract<Spend, { kind: 'measured' }> =>
  s.kind === 'measured'

/**
 * **What a run nobody measured carries, and it is a value rather than a zero.**
 * One definition, beside the type it is a value of, so no caller writes its
 * own default and no caller's default is `$0`.
 */
export const NOTHING_MEASURED: Spend = {
  kind: 'unmeasured',
  why: 'no spend measured for this run',
}

const WHY_NO_DOLLARS: Readonly<Record<RunnerWithoutDollars, string>> = {
  codex: 'Codex logged no token counts, and its rate limits are percentages, not dollars',
  agy: 'Antigravity logged no token counts, and it logs no rate limits or dollars',
}

/**
 * **The spend of a run whose log held no token counts.**
 *
 * All three runners log tokens, and `PRICES` prices them, so a run with token
 * counts is measured from its log, whatever its runner. This is for a run
 * without them. Claude returns `null`: its status line prints a dollar figure,
 * so the caller looks for a `'pane'` spend before it falls back to
 * `NOTHING_MEASURED`. Codex's other reading is a percentage of a window and
 * Antigravity has none, and neither is a reason to write a dollar zero.
 *
 * In Orrery this said Codex had no dollar spend at all. That was true
 * there, where nothing priced Codex tokens, and is not true here.
 */
export const runnerSpend = (runner: RunnerKind): Spend | null =>
  runner === 'claude_code' ? null : { kind: 'unmeasured', runner, why: WHY_NO_DOLLARS[runner] }

/** What a measured spend is worth to arithmetic. `unmeasured` contributes nothing. */
export const measuredDollars = (s: Spend): Dollars | null => (isMeasured(s) ? s.dollars : null)
