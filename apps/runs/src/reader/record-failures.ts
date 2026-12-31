// The failed steps of one run, for the record reply. Pure.
//
// A step failed when its log says so: `Step.isError`, which each runner's reader sets from the
// result it wrote. A step with no result in the log is neither failed nor passed, so it is
// counted apart.

import type { Step, ToolCategory } from 'agent-logs'

import type { FailedStep, RecordFailures, RecordRow } from './api'

/** Steps by start, then number: the order of the table's rows. */
const inOrder = (a: Step, b: Step): number => a.startedAt - b.startedAt || a.sequenceIndex - b.sequenceIndex

/**
 * How many times in a row each failed command failed, by step id. A streak is one session's runs
 * of the same command text, each failed. Other steps may come between; a run of that command that
 * passed, or that has no result, ends it. A command that failed once has no entry.
 */
export function failureStreaks(steps: readonly Step[]): ReadonlyMap<string, { readonly nth: number; readonly of: number }> {
  const open = new Map<string, string[]>()
  const streaks: string[][] = []
  for (const step of steps) {
    if (step.category !== 'Command' || step.command.trim() === '') continue
    const key = JSON.stringify([step.sessionId, step.command])
    if (!step.isError) {
      open.delete(key)
      continue
    }
    const held = open.get(key)
    if (held !== undefined) {
      held.push(step.id)
      continue
    }
    const streak: string[] = [step.id]
    open.set(key, streak)
    streaks.push(streak)
  }
  const out = new Map<string, { nth: number; of: number }>()
  for (const streak of streaks) {
    if (streak.length < 2) continue
    for (const [i, id] of streak.entries()) out.set(id, { nth: i + 1, of: streak.length })
  }
  return out
}

export function failuresOf(unordered: readonly Step[]): RecordFailures {
  const steps = [...unordered].sort(inOrder)
  const streaks = failureStreaks(steps)
  const byCategory: Record<ToolCategory, number> = { Read: 0, Command: 0, Edit: 0, Web: 0, Agent: 0, Other: 0 }
  const failed: FailedStep[] = []
  let withoutResult = 0
  for (const step of steps) {
    if (!step.isError) {
      if (step.endedAt === null) withoutResult += 1
      continue
    }
    byCategory[step.category] += 1
    failed.push({
      id: step.id,
      sequenceIndex: step.sequenceIndex,
      startedAt: step.startedAt,
      sessionId: step.sessionId,
      category: step.category,
      streak: streaks.get(step.id) ?? null,
    })
  }
  return { byCategory, steps: failed, withoutResult }
}

/** The rows of the steps that failed. Waits go: they are no step. */
export const failedRowsOf = (rows: readonly RecordRow[]): readonly RecordRow[] => rows.filter((row) => row.kind === 'step' && row.step.isError)
