/**
 * Normalize Claude status drops and Codex budget prints into source-level
 * plan-window readings.
 *
 * This is package data for Orrery. No Runs screen reads plan percentages.
 */

import type { SourceId } from './primitives.js'
import { instant } from './primitives.js'
import type { CodexUsagePrint } from './codex-budget.js'
import { codexWindowsOf } from './codex-budget.js'
import type { StatusDrop } from './status-drop.js'
import type { RunnerKind } from './runner.js'
import type { PlanWindowReading } from './types/usage.js'

const DROP_WINDOWS = [
  { key: 'five', window: '5h', windowMinutes: 300 },
  { key: 'week', window: '7d', windowMinutes: 10_080 },
] as const

/** One reading for each status-drop window that carried a figure. */
export function planWindowsOfDrop(sourceId: SourceId, drop: StatusDrop): readonly PlanWindowReading[] {
  const readings: PlanWindowReading[] = []
  for (const spec of DROP_WINDOWS) {
    const window = drop[spec.key]
    if (window === null) continue
    readings.push({
      sourceId,
      runner: 'claude_code',
      unit: 'percent',
      window: spec.window,
      windowMinutes: spec.windowMinutes,
      used: window.used,
      remaining: 100 - window.used,
      resetAt: window.resetAt,
      readAt: drop.writtenAt,
      source: 'statusline rate_limits',
      live: drop.live,
      unavailableReason: null,
    })
  }
  return readings
}

/** Every Codex window with a figure, including reset and nonstandard windows. */
export function planWindowsOfCodex(
  sourceId: SourceId,
  print: CodexUsagePrint,
): readonly PlanWindowReading[] {
  if (print.kind === 'unavailable') return []
  return codexWindowsOf(print).map((window) => ({
    sourceId,
    runner: 'codex',
    unit: 'percent',
    window: window.window,
    windowMinutes: window.windowMinutes,
    used: window.used,
    remaining: 100 - window.used,
    resetAt: window.resetAt,
    readAt: print.readAt,
    source: 'session JSONL rate_limits',
    live: window.live,
    unavailableReason: null,
  }))
}

/** An explicit unavailable state for a runner with no usable plan reading. */
export function unavailablePlanWindow(
  sourceId: SourceId,
  runner: RunnerKind,
  reason: 'api_billed' | 'no_statusline_drops' | 'no_rate_limits_in_logs' | 'stale',
): PlanWindowReading {
  return {
    sourceId,
    runner,
    unit: 'percent',
    window: 'unknown',
    windowMinutes: null,
    used: null,
    remaining: null,
    resetAt: null,
    // There is no observation time when the reading itself is unavailable.
    readAt: instant(0),
    source:
      runner === 'claude_code'
        ? 'statusline rate_limits'
        : runner === 'codex'
          ? 'session JSONL rate_limits'
          : 'transcript_full.jsonl',
    live: false,
    unavailableReason: reason,
  }
}

/** Prefer live readings, then the newest observation, for one named window. */
export function currentPlanWindow(
  readings: readonly PlanWindowReading[],
  window: string,
): PlanWindowReading | null {
  let current: PlanWindowReading | null = null
  for (const reading of readings) {
    if (reading.window !== window) continue
    if (current === null || (reading.live && !current.live) || (reading.live === current.live && reading.readAt > current.readAt)) {
      current = reading
    }
  }
  return current
}
