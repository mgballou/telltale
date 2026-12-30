/**
 * Tool categories, steps, turns, waits, and idle gaps.
 */

import type { AbsPath, Duration, Instant, RunId, SessionId, StepId } from '../primitives.js'
import type { CostEstimate, UsageMeasurement } from './usage.js'

/** Normalized UI tool buckets. */
export const TOOL_CATEGORIES = ['Read', 'Command', 'Edit', 'Web', 'Agent', 'Other'] as const
export type ToolCategory = (typeof TOOL_CATEGORIES)[number]

/** Line counts added and removed by an `Edit` step. */
export interface DiffStats {
  readonly added: number
  readonly removed: number
}

/** Fields shared across every `Step` variant. */
export interface StepBase {
  readonly id: StepId
  readonly callId: string
  readonly apiCallId: string
  readonly sessionId: SessionId
  readonly sequenceIndex: number
  readonly rawToolName: string
  readonly startedAt: Instant
  readonly endedAt: Instant | null
  readonly duration: Duration | null
  readonly isError: boolean
  readonly filesTouched: readonly AbsPath[]
  readonly summary: string
  /** Omitted in `StepRow` (`OmitEach`) and loaded on demand by `getStepDetail`. */
  readonly outputPreview?: string | null
  readonly tokenShare: UsageMeasurement
  readonly tokenShareTotal: number
  readonly costShare: CostEstimate
}

/** One tool call joined to its result, discriminated by `category`. */
export type Step =
  | (StepBase & { readonly category: 'Read' })
  | (StepBase & {
      readonly category: 'Command'
      readonly command: string
      /** Where it started, when the log says. */
      readonly folder?: string
      /** Its exit, when the log gives the number. */
      readonly exitCode?: number
    })
  | (StepBase & {
      readonly category: 'Edit'
      readonly diffStats: DiffStats
      /** Omitted in `StepRow` (`OmitEach`) and loaded on demand by `getStepDetail`. */
      readonly diffPreview?: string | null
    })
  | (StepBase & { readonly category: 'Web'; readonly queryOrUrl: string | null })
  | (StepBase & { readonly category: 'Agent'; readonly spawnedSessionId: SessionId | null })
  | (StepBase & { readonly category: 'Other' })

/** One prompt typed by a person. */
export interface Turn {
  readonly id: string
  readonly sessionId: SessionId
  readonly index: number
  readonly startedAt: Instant
  readonly endedAt: Instant
  readonly previewText: string
  readonly assistantReplyText: string | null
}

/** A pause where the agent waited for the person's next prompt. */
export interface Wait {
  readonly id: string
  readonly runId: RunId
  readonly turnId: string
  readonly startedAt: Instant
  readonly endedAt: Instant
  readonly duration: Duration
}

/** An inactivity stretch across the run exceeding threshold `G`. */
export interface IdleGap {
  readonly id: string
  readonly runId: RunId
  readonly startedAt: Instant
  readonly endedAt: Instant
  readonly duration: Duration
  readonly includesWait: boolean
}
