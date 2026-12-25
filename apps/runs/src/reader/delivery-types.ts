// The wire shapes of `getDeliveryView`: did the work a goal asked for ship? `delivery-view.ts`
// holds the rules. No path or byte offset is in any of them.

import type { CostEstimate, Duration, Instant, ReviewAnswer, RunId } from 'agent-logs'

/* ---- the request ---- */

export interface DeliveryViewRequest {
  readonly goal: DeliveryGoal
  readonly asOf: Instant                          // the UI's clock, for the open wait
}

export interface DeliveryGoal {
  readonly asked: string | null                   // null: the first attempt's title stands in
  readonly links: readonly GoalLink[]
  readonly records: readonly GoalRecord[]         // what the user recorded by hand
}

/** What ties runs to the goal. A branch name or a title is not one. */
export type GoalLink =
  | { readonly kind: 'pull-request'; readonly address: string }  // https://<host>/<owner>/<repo>/pull/<n>
  | { readonly kind: 'commit'; readonly commit: string }         // 7 to 40 hex digits
  | { readonly kind: 'run'; readonly runId: RunId }              // the pull request or commits this run worked on

/** A link the user recorded. `at` null: an attempt or review counts from its run's end, a use from its start. */
export type GoalRecord =
  | { readonly kind: 'attempt'; readonly runId: RunId; readonly at: Instant | null }
  | { readonly kind: 'review'; readonly runId: RunId; readonly at: Instant | null; readonly answer: 'approved' | 'changes-requested' }
  | {
      readonly kind: 'use'
      readonly runId: RunId | null                // null: a person used it outside any run; `at` is then required
      readonly at: Instant | null
      readonly result: 'worked' | 'failed'
      readonly commit: string | null              // the commit used, when known
    }

/* ---- the answer ---- */

/** A figure, or why there is none. Never 0 or null for "not measured". */
export type Figure<T> =
  | { readonly kind: 'measured'; readonly value: T }
  | { readonly kind: 'partial'; readonly value: T; readonly measuredRuns: number; readonly totalRuns: number; readonly why: string }
  | { readonly kind: 'unmeasured'; readonly why: string }

export type DeliveryStatus = 'shipped' | 'not-shipped' | 'unknown'
export type HandoffStep = 'attempt' | 'review' | 'correction' | 'use'

/** The earliest handoff that did not happen (`broken`) or that nothing shows (`unproven`). */
export interface BrokenHandoff {
  readonly step: HandoffStep
  readonly state: 'broken' | 'unproven'
  readonly attempt: number | null
  readonly runId: RunId | null                    // the run to open: the one before the gap
  readonly why: string
}

export interface NextStep {
  readonly kind: 'none' | 'link' | 'correct' | 'review' | 'use'
  readonly text: string
}

/** Where a fact comes from: the run's own log, or the user's record. */
export type EvidenceSource = 'log' | 'recorded'

export interface DeliveryReview {
  readonly runId: RunId
  readonly at: Instant
  readonly answer: ReviewAnswer
  readonly confirmed: boolean                     // false: the log does not show that the review was sent
  readonly source: EvidenceSource
  readonly pullRequest: string | null             // the one it was sent to; null when recorded by hand
  readonly separate: boolean                      // false: a run that made the attempt; its approval does not count
}

export interface DeliveryUse {
  readonly runId: RunId | null
  readonly at: Instant
  readonly result: 'worked' | 'failed'
  readonly commit: string | null
  readonly counts: { readonly kind: 'yes' } | { readonly kind: 'no'; readonly why: string }
}

export interface DeliveryAttempt {
  readonly number: number                         // from 1
  readonly runIds: readonly RunId[]               // empty: reviewed or used, but no log shows who made it
  readonly commit: string | null
  readonly at: Instant                            // when it was last handed over
  readonly turnEnded: Figure<Instant>             // the maker's process fact, apart from merge and use
  readonly reviews: readonly DeliveryReview[]
  readonly uses: readonly DeliveryUse[]
}

export interface DeliveryMerge {
  readonly pullRequest: string
  readonly runId: RunId
  readonly at: Instant
  readonly confirmed: boolean
}

export type RunRole = 'attempt' | 'review' | 'merge' | 'use' | 'mention'

export interface DeliveryRun {
  readonly runId: RunId
  readonly roles: readonly RunRole[]              // 'mention' alone: it named the work, and no total counts it
  readonly servesOtherGoals: boolean              // it also worked on another pull request; its whole figures count here
  readonly found:                                 // `missing`: recorded, but not in the index
    | {
        readonly kind: 'indexed'
        readonly title: string
        readonly sourceLabel: string
        readonly primaryModel: string
        readonly startedAt: Instant
        readonly endedAt: Instant
        readonly tokens: Figure<number>
        readonly costEstimate: CostEstimate
      }
    | { readonly kind: 'missing'; readonly why: string }
}

export interface DeliveryTotals {                 // each run counts once, refused attempts included
  readonly runCount: number
  readonly retries: Figure<number>                // attempts after the first
  readonly elapsed: Figure<Duration>              // from the first handoff to the last
  readonly openWait: Figure<Duration>             // from the last handoff to asOf; 0 once shipped
  readonly waitedOnYou: Figure<Duration>          // inside the runs
  readonly tokens: Figure<number>
  readonly costEstimate: CostEstimate
  readonly costPerDelivery:
    | { readonly kind: 'estimated'; readonly deliveries: number; readonly costEstimate: CostEstimate }
    | { readonly kind: 'undefined'; readonly why: string }
}

export interface DeliveryView {
  readonly asked:
    | { readonly kind: 'stated'; readonly text: string }
    | { readonly kind: 'from-run'; readonly text: string; readonly runId: RunId }
    | { readonly kind: 'unknown'; readonly why: string }
  readonly status: DeliveryStatus
  readonly why: string
  readonly brokenHandoff: BrokenHandoff | null    // null when shipped
  readonly next: NextStep
  readonly pullRequests: readonly string[]
  readonly commits: readonly string[]
  readonly attempts: readonly DeliveryAttempt[]
  readonly merges: readonly DeliveryMerge[]       // a fact beside the answer; a merge ships nothing
  readonly runs: readonly DeliveryRun[]
  readonly totals: DeliveryTotals
  readonly gaps: readonly string[]                // links and records that could not be placed; any one makes the answer unknown
}
