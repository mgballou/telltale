/**
 * Builds the shared summary of a run.
 *
 * It writes each field out by name and copies no object, so a field added to a run later
 * stays home until someone adds it here and to the format. Nothing a person or a model
 * wrote goes in: no title, prompt, reply, command, output, path, project, folder, branch,
 * session id or link.
 */

import type { CostEstimate, Run, Session, StepBase, SubAgent, ToolCategory, UsageMeasurement, Wait } from 'agent-logs'
import { z } from 'zod'

import type { SharedCost, SharedLane, SharedSpan, SharedStep, SharedTokens, ShareSummary } from './format.js'
import { FORMAT_VERSION, roundedDollars } from './format.js'
import { sharedModelOf, sharedToolOf } from './names.js'

/** The parts of a run this reads. A `RunRecord` from `agent-logs` has them all. */
export interface RunToShare {
  readonly run: Pick<
    Run,
    'runner' | 'models' | 'startedAt' | 'wallDuration' | 'activeDuration' | 'tokens' | 'costEstimate'
  >
  readonly subAgents: readonly Pick<SubAgent, 'id' | 'startedAt' | 'endedAt' | 'tokens' | 'costEstimate'>[]
  readonly steps: readonly (Pick<
    StepBase,
    'sessionId' | 'sequenceIndex' | 'rawToolName' | 'startedAt' | 'duration' | 'isError'
  > & { readonly category: ToolCategory })[]
  readonly waits: readonly Pick<Wait, 'startedAt' | 'duration'>[]
  readonly idleGaps: readonly Pick<Wait, 'startedAt' | 'duration'>[]
}

/** A clock that stepped back can make a length negative; the format holds none. */
const length = (ms: number): number => Math.max(0, Math.round(ms))

function tokensOf(usage: UsageMeasurement): SharedTokens {
  if (usage.kind === 'unmeasured') return { kind: 'unmeasured' }
  const t = usage.tokens
  return {
    kind: 'measured',
    input: t.inputTokens,
    output: t.outputTokens,
    cacheRead: t.cacheReadTokens,
    cacheWrite: t.cacheWrite5mTokens + t.cacheWrite1hTokens + (t.cacheWriteUnknownTokens ?? 0),
  }
}

/** The reason an estimate gives is free text, and names models, so it stays home. */
function costOf(estimate: CostEstimate): SharedCost {
  if (estimate.kind === 'unmeasured') return { kind: 'unmeasured' }
  const pricesAsOf = z.iso.date().safeParse(estimate.priceTableVersion).data ?? null
  if (estimate.kind === 'priced') return { kind: 'priced', dollars: roundedDollars(estimate.dollars), pricesAsOf }
  if (estimate.partialDollars === undefined) return { kind: 'unpriced', pricesAsOf }
  const { totalRunCount, pricedRunCount } = estimate
  const unpriced =
    totalRunCount !== undefined && pricedRunCount !== undefined
      ? totalRunCount - pricedRunCount
      : estimate.unpricedModels.length
  return { kind: 'partial', dollars: roundedDollars(estimate.partialDollars), unpriced, pricesAsOf }
}

/** Public names, the most used first. Two private models become one `Other model`. */
function modelsOf(run: RunToShare['run']): string[] {
  const byCalls = [...run.models].sort((a, b) => b.calls - a.calls || (a.model < b.model ? -1 : 1))
  return [...new Set(byCalls.map((m) => sharedModelOf(m.model)))]
}

export function shareSummaryOf(record: RunToShare): ShareSummary {
  const { run } = record
  const at = (instant: number): number => length(instant - run.startedAt)
  const spanOf = (s: { readonly startedAt: number; readonly duration: number }): SharedSpan => ({
    at: at(s.startedAt),
    ms: length(s.duration),
  })
  const byTime = (a: SharedSpan, b: SharedSpan): number => a.at - b.at || a.ms - b.ms

  // A session id picks the lane number and goes no further.
  const agents = [...record.subAgents].sort(
    (a, b) => a.startedAt - b.startedAt || a.endedAt - b.endedAt || (a.id < b.id ? -1 : 1),
  )
  const laneOf = new Map<Session['id'], number>(agents.map((agent, i) => [agent.id, i + 1]))
  const lanes = agents.map(
    (agent): SharedLane => ({
      at: at(agent.startedAt),
      ms: length(agent.endedAt - agent.startedAt),
      tokens: tokensOf(agent.tokens),
      cost: costOf(agent.costEstimate),
    }),
  )

  const steps = record.steps
    .map((step) => ({ step, lane: laneOf.get(step.sessionId) ?? 0 }))
    .sort((a, b) => a.step.startedAt - b.step.startedAt || a.lane - b.lane || a.step.sequenceIndex - b.step.sequenceIndex)
    .map(
      ({ step, lane }): SharedStep => ({
        lane,
        at: at(step.startedAt),
        ms: step.duration === null ? null : length(step.duration),
        category: step.category,
        tool: sharedToolOf(step.rawToolName),
        failed: step.isError,
      }),
    )

  return {
    version: FORMAT_VERSION,
    runner: run.runner,
    models: modelsOf(run),
    startedAt: run.startedAt,
    wallMs: length(run.wallDuration),
    activeMs: length(run.activeDuration),
    tokens: tokensOf(run.tokens),
    cost: costOf(run.costEstimate),
    lanes,
    steps,
    waits: record.waits.map(spanOf).sort(byTime),
    idleGaps: record.idleGaps.map(spanOf).sort(byTime),
  }
}
