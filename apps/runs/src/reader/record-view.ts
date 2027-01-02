// `getRecordView`: one run read in full
// by the package's `ScanIndex.openRun`, shaped for the record page. Pure: the service opens the
// run, keeps it, and asks this module for the reply and for pages of rows.
//
// Nothing here rebuilds a rule of the package: lanes, blocking, hour groups, waits and idle
// gaps come from `RunAssembler` as it built them.

import type { Project, RunId, RunRecord, Step, ToolCategory, Wait } from 'agent-logs'
import { runId as runIdOf } from 'agent-logs'

import { failuresOf } from './record-failures'
import type { RecordRow, RecordStats, RecordView, RecordViewRequest, StepPage, StepRow } from './api'
import { cursorOf, WHOLE_RUN } from './record-steps'
import type { Checked } from './wire'
import { brandOf, invalid, isObject } from './wire'

/** A run is played back in short mode when it is this short in wall time or in steps. */
export const SHORT_WALL_MS = 4 * 3_600_000
export const SHORT_STEPS = 300
/** `firstPage` holds the whole run up to this many steps, with the waits among them. */
export const FIRST_PAGE_STEPS = 1000

export function checkRecordViewRequest(params: unknown): Checked<RecordViewRequest> {
  if (!isObject(params)) return { ok: false, error: invalid('params', 'Expected an object') }
  const { runId } = params
  if (typeof runId !== 'string' || runId.length === 0) return { ok: false, error: invalid('runId', 'Expected a run id') }
  return brandOf('runId', () => ({ runId: runIdOf(runId) }))
}

/** The rule alone, so the record page can apply it to an index row when the file is gone. */
export function playbackModeFor(wallDuration: number, stepCount: number): 'short' | 'long' {
  return wallDuration <= SHORT_WALL_MS || stepCount <= SHORT_STEPS ? 'short' : 'long'
}

export function playbackModeOf(record: RunRecord): 'short' | 'long' {
  const { run } = record
  return playbackModeFor(Number(run.wallDuration), run.stepCount)
}

/** The stats strip: the run's own figures, with each tool category's share of the tokens. */
export function statsOf(record: RunRecord): RecordStats {
  const { run } = record
  const toolTokens: Record<ToolCategory, RecordStats['toolTokens'][ToolCategory]> = { Read: 0, Command: 0, Edit: 0, Web: 0, Agent: 0, Other: 0 }
  const measured = new Set<ToolCategory>()
  for (const { category, tokenShare, tokenShareTotal } of record.steps) {
    const sum = toolTokens[category]
    if (tokenShare.kind === 'measured') {
      measured.add(category)
      toolTokens[category] = (typeof sum === 'number' ? sum : 0) + tokenShareTotal
    } else if (!measured.has(category)) toolTokens[category] = tokenShare
  }
  return {
    costEstimate: run.costEstimate,
    stepCount: run.stepCount,
    toolCounts: run.toolCounts,
    toolTokens,
    subAgentCount: run.subAgentCount,
    waitCount: run.waitCount,
    totalWaitDuration: run.totalWaitDuration,
    turnCount: run.turnCount,
    activeDuration: run.activeDuration,
    tokensTotal: run.tokensTotal,
  }
}

/** A step without its output and diff text, which `getStepDetail` returns. */
export function stepRowOf(step: Step): StepRow {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- taken out so the row leaves it behind
  const { outputPreview, ...rest } = step
  if (rest.category !== 'Edit') return rest
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- as above
  const { diffPreview, ...edit } = rest
  return edit
}

/** Steps and waits in time order: by `startedAt`, then `sequenceIndex`; a wait after the steps that start with it. */
export function rowsOf(record: RunRecord): RecordRow[] {
  const keyed: { at: number; seq: number; row: RecordRow }[] = [
    ...record.steps.map((step) => ({ at: Number(step.startedAt), seq: step.sequenceIndex, row: { kind: 'step' as const, step: stepRowOf(step) } })),
    ...record.waits.map((wait: Wait) => ({ at: Number(wait.startedAt), seq: Number.MAX_SAFE_INTEGER, row: { kind: 'wait' as const, wait } })),
  ]
  keyed.sort((a, b) => a.at - b.at || a.seq - b.seq)
  return keyed.map((k) => k.row)
}

export function firstPageOf(runId: RunId, rows: readonly RecordRow[], stamp: string): StepPage {
  // Cut before the step past the limit, so the waits among the first steps come too.
  let steps = 0
  let end = rows.length
  for (const [i, row] of rows.entries()) {
    if (row.kind !== 'step') continue
    steps += 1
    if (steps > FIRST_PAGE_STEPS) {
      end = i
      break
    }
  }
  const page = rows.slice(0, end)
  return {
    runId,
    window: null,
    rows: page,
    totalInWindow: rows.length,
    nextCursor: rows.length > page.length ? cursorOf(page.length, stamp, WHOLE_RUN) : null,
  }
}

export function recordViewOf(record: RunRecord, project: Project, rows: readonly RecordRow[], stamp: string): RecordView {
  return {
    run: record.run,
    project,
    playbackMode: playbackModeOf(record),
    subAgents: record.subAgents,
    subAgentGroups: record.subAgentGroups,
    waits: record.waits,
    idleGaps: record.idleGaps,
    turns: record.turns,
    statsStrip: statsOf(record),
    failures: failuresOf(record.steps),
    limitStops: record.limitStops,
    firstPage: firstPageOf(record.run.id, rows, stamp),
  }
}
