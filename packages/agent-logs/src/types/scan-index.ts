/**
 * Cached per-run scan index entry.
 */

import type {
  AbsPath,
  Duration,
  Instant,
  ProjectId,
  RunId,
  SourceId,
} from '../primitives.js'
import type { RunDelivery } from '../delivery/marks.js'
import type { CostBreakdown, ModelCostPart } from '../rollups.js'
import type { RunnerKind } from '../runner.js'
import type { ToolCategory } from './step.js'
import type { CostEstimate, ModelCount, ModelTokens, UsageMeasurement } from './usage.js'

/** Incremental invalidation key for one log file in a run. */
export interface FileFingerprint {
  readonly path: AbsPath
  readonly mtimeMs: Instant
  readonly sizeBytes: number
  readonly byteOffset: number
}

/** Cached per-run summary row persisted between launches. */
export interface ScanIndexEntry {
  readonly runId: RunId
  readonly sourceId: SourceId
  readonly sourceLabel: string
  readonly projectId: ProjectId
  readonly projectName: string
  readonly runner: RunnerKind
  readonly rootFilePath: AbsPath
  /** The root session’s folder. Absent in entries saved before project lookups were cached. */
  readonly rootCwd?: AbsPath | null
  readonly fileFingerprints: readonly FileFingerprint[]
  readonly title: string
  readonly primaryModel: string
  readonly models: readonly ModelCount[]
  readonly startedAt: Instant
  readonly endedAt: Instant
  readonly wallDuration: Duration
  readonly activeDuration: Duration
  readonly stepCount: number
  readonly subAgentCount: number
  readonly turnCount: number
  readonly waitCount: number
  readonly totalWaitDuration: Duration
  readonly toolCounts: Readonly<Record<ToolCategory, number>>
  readonly tokens: UsageMeasurement
  /** Per-model deduplicated tokens so `PRICES_VERSION` updates reprice without rescanning. */
  readonly tokensByModel: readonly ModelTokens[]
  /**
   * Each session's pricing buckets, the root first; `[]` for a session with no token
   * usage. A reprice sums the sessions one by one, as `Run.costEstimate` does, so N in
   * `$X+ (N unpriced)` still counts sessions.
   */
  readonly tokensBySession: readonly (readonly ModelCostPart[])[]
  /** An older snapshot's log still needs a scan to recover per-call billing facts. */
  readonly pricingRescanPending?: true
  readonly tokensTotal: number
  readonly costEstimate: CostEstimate
  /** Cached dollar and token parts from the same calculation as the estimate. */
  readonly costBreakdown?: CostBreakdown
  readonly filesTouched: readonly AbsPath[]
  readonly toolsUsed: readonly string[]
  /** Pull requests and commits the run worked on. Every scanned entry has it; absent means not read. */
  readonly delivery?: RunDelivery
}
