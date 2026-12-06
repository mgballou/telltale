/**
 * Sessions, top-level runs, and spawned sub-agents.
 */

import type {
  AbsPath,
  Duration,
  Instant,
  ProjectId,
  RunId,
  SessionId,
  SourceId,
  StepId,
} from '../primitives.js'
import type { RunnerKind } from '../runner.js'
import type { ToolCategory } from './step.js'
import type { CostEstimate, ModelCount, UsageMeasurement } from './usage.js'

/** One parsed transcript or rollout file. */
export interface Session {
  readonly id: SessionId
  readonly runner: RunnerKind
  readonly sourceId: SourceId
  readonly logFilePath: AbsPath
  readonly parentSessionId: SessionId | null
  readonly cwd: AbsPath | null
  readonly projectId: ProjectId
  readonly startedAt: Instant
  readonly endedAt: Instant
  readonly title: string
  readonly models: readonly ModelCount[]
  readonly primaryModel: string
  readonly ownTokens: UsageMeasurement
  readonly ownCostEstimate: CostEstimate
  readonly isCompactCount: number
  readonly syntheticRowCount: number
  readonly entrypoint: string | null
}

/** A top-level session rolling up itself and all descendant sub-agents. */
export interface Run {
  readonly id: RunId
  readonly rootSession: Session
  readonly projectId: ProjectId
  readonly sourceId: SourceId
  readonly sourceLabel: string
  readonly runner: RunnerKind
  readonly title: string
  readonly primaryModel: string
  readonly models: readonly ModelCount[]
  readonly startedAt: Instant
  readonly endedAt: Instant
  readonly wallDuration: Duration
  readonly activeDuration: Duration
  readonly turnCount: number
  readonly stepCount: number
  readonly subAgentCount: number
  readonly waitCount: number
  readonly totalWaitDuration: Duration
  readonly tokens: UsageMeasurement
  readonly tokensTotal: number
  readonly costEstimate: CostEstimate
  readonly toolCounts: Readonly<Record<ToolCategory, number>>
  readonly filesTouched: readonly AbsPath[]
}

/** A child session spawned by a run or another sub-agent. */
export interface SubAgent {
  readonly id: SessionId
  readonly parentRunId: RunId
  readonly parentSessionId: SessionId
  readonly spawnStepId: StepId | null
  readonly agentType: string | null
  readonly depth: number
  readonly startedAt: Instant
  readonly endedAt: Instant
  readonly stepCount: number
  readonly blocking: boolean
  readonly lane: number
  readonly tokens: UsageMeasurement
  readonly costEstimate: CostEstimate
}
