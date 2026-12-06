/**
 * Runner-neutral usage evidence.
 *
 * A percentage of a provider window, a token count and a dollar amount are
 * different facts. Keeping the unit beside the number is what prevents a
 * runner with a non-dollar allowance from becoming a fake dollar measurement.
 *
 * Lifted from `orrery/packages/deciding/src/usage.ts` (3490109)
 * and trimmed:
 *
 * - The runners are the three v1 runners: Claude, Codex and Antigravity
 *   (`'agy'`). Orrery dropped `'agy'`; helm-core's copy still has it.
 *   pi, Cursor and Copilot stay behind, and Copilot's `'aic'` unit with them.
 * - `InstallIdentity`, `UsageLedger`, `sameInstall`, `emptyUsageLedger` and
 *   `appendUsage` stay behind. A reading here belongs to a folder the user
 *   registered, so it carries a `SourceId` where it carried an install.
 * - A reading is a union on `unavailableReason`. An unavailable reading cannot
 *   carry a figure, and an available one cannot lack one.
 */

import type { Instant, SourceId } from './primitives.js'
import type { RunnerKind } from './runner.js'

export const USAGE_UNITS = ['dollars', 'tokens', 'percent'] as const
export type UsageUnit = (typeof USAGE_UNITS)[number]

interface ReadingBase {
  /** The registered folder the reading came from. Never charged to another. */
  readonly sourceId: SourceId
  readonly runner: RunnerKind
  readonly unit: UsageUnit
  /** Provider window name, such as `5h`, `7d`, `session` or `account`. */
  readonly window: string
  readonly resetAt: Instant | null
  readonly readAt: Instant
  /** The local instrument or file that supplied the reading. */
  readonly source: string
}

/** One reading, with an explicit reason when its value was unavailable. */
export type RunnerUsageReading =
  | (ReadingBase & {
      readonly used: number
      /** `null` when the window states no cap, as a token count does not. */
      readonly remaining: number | null
      /** `null` means the reading's value was available. */
      readonly unavailableReason: null
    })
  | (ReadingBase & {
      readonly used: null
      readonly remaining: null
      /** Why there is no figure. It is never a zero. */
      readonly unavailableReason: string
    })
