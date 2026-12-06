import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { codexWindowsOf } from '../src/codex-budget.js'
import { currentPlanWindow, planWindowsOfCodex, planWindowsOfDrop, unavailablePlanWindow } from '../src/plan-window.js'
import { instant, sourceId } from '../src/primitives.js'
import type { StatusDrop } from '../src/status-drop.js'
import type { PlanWindowReading } from '../src/types/usage.js'
import { dropKeyOfName, dropOf } from '../src/status-drop.js'
import type { CodexUsagePrint } from '../src/codex-budget.js'
import { printOf, scanCodexLines } from '../src/codex-sessions.js'
import { premium, reading, T0 } from './codex-lines.js'

const STATUSLINE_FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/statusline')
const SOURCE_ID = sourceId('fictional-source')
const READ_AT = instant(1_788_500_000_000)

const available = (
  reading: PlanWindowReading | undefined,
): Extract<PlanWindowReading, { readonly unavailableReason: null }> => {
  if (reading?.unavailableReason !== null) {
    throw new Error('Expected an available plan-window reading')
  }
  return reading
}

const statusDropFixtures = (): readonly StatusDrop[] => {
  const drops: StatusDrop[] = []
  for (const name of readdirSync(STATUSLINE_FIXTURES)) {
    if (dropKeyOfName(name) === null) continue
    const drop = dropOf(readFileSync(join(STATUSLINE_FIXTURES, name), 'utf8'), READ_AT)
    if (drop !== null) drops.push(drop)
  }
  return drops
}

describe('Claude status drops become plan-window readings', () => {
  it('maps all seven shipped drops and retains their live state', () => {
    const readings = statusDropFixtures().flatMap((drop) => planWindowsOfDrop(SOURCE_ID, drop))
    const live = readings.filter((reading) => reading.live)
    const idle = readings.filter((reading) => !reading.live)

    expect(live).toHaveLength(8)
    expect(idle).toHaveLength(3)
    expect(readings.every((reading) => reading.runner === 'claude_code')).toBe(true)
    expect(readings.every((reading) => reading.sourceId === SOURCE_ID && reading.readAt === READ_AT)).toBe(true)
    expect(readings.filter((reading) => reading.window === '5h')).toHaveLength(4)
    expect(readings.filter((reading) => reading.window === '7d')).toHaveLength(7)
  })

  it('keeps an overspent figure and maps both reset times', () => {
    const drop = dropOf(
      JSON.stringify({
        rate_limits: {
          five_hour: { used_percentage: 130, resets_at: 1_788_589_800 },
          seven_day: { used_percentage: 47, resets_at: 1_788_858_000 },
        },
      }),
      READ_AT,
    )
    expect(drop).not.toBeNull()
    if (drop === null) throw new Error('The fixture drop should parse')
    const [five, week] = planWindowsOfDrop(SOURCE_ID, drop)
    expect(five).toMatchObject({ window: '5h', windowMinutes: 300, used: 130, remaining: -30, live: true })
    expect(five?.resetAt).toEqual(instant(1_788_589_800_000))
    expect(week?.resetAt).toEqual(instant(1_788_858_000_000))
  })
})

describe('Codex prints become plan-window readings', () => {
  it('uses the Codex window builder and preserves a 43,200-minute window', () => {
    const print: CodexUsagePrint = {
      kind: 'read',
      readAt: READ_AT,
      windows: [
        { used_percent: 12, window_minutes: 300, resets_at: 1_788_589_800 },
        { used_percent: 82, window_minutes: 10_080, resets_at: 1_788_858_000 },
        { used_percent: 104, window_minutes: 43_200, resets_at: 1_791_000_000 },
      ],
    }
    const readings = planWindowsOfCodex(SOURCE_ID, print)
    expect(readings.map(({ window, windowMinutes, used, live }) => ({ window, windowMinutes, used, live }))).toEqual([
      { window: '5h', windowMinutes: 300, used: 12, live: true },
      { window: '7d', windowMinutes: 10_080, used: 82, live: true },
      { window: '30d', windowMinutes: 43_200, used: 104, live: true },
    ])
    expect(readings[2]?.remaining).toBe(-4)
    expect(readings[1]?.resetAt).toEqual(instant(1_788_858_000_000))
    expect(codexWindowsOf(print)).toHaveLength(3)
  })

  it('keeps reset windows as history and returns no windows for a premium null event', () => {
    const resetPrint: CodexUsagePrint = {
      kind: 'read',
      readAt: READ_AT,
      windows: [{ used_percent: 63, window_minutes: 300, reset: true }],
    }
    expect(planWindowsOfCodex(SOURCE_ID, resetPrint)).toMatchObject([{ window: '5h', used: 63, live: false }])

    const premiumAnswer = scanCodexLines([reading(T0, 22), premium(T0 + 1)])
    const premiumPrint = printOf(premiumAnswer.reading, new Map(), instant(T0 * 1000))
    expect(planWindowsOfCodex(SOURCE_ID, premiumPrint)).toHaveLength(2)
    expect(planWindowsOfCodex(SOURCE_ID, printOf(scanCodexLines([premium(T0)]).reading, new Map(), instant(T0 * 1000)))).toEqual([])
  })
})

describe('unavailable and current plan-window readings', () => {
  it('represents Antigravity with its reason', () => {
    expect(unavailablePlanWindow(SOURCE_ID, 'agy', 'no_rate_limits_in_logs')).toMatchObject({
      sourceId: SOURCE_ID,
      runner: 'agy',
      unit: 'percent',
      window: 'unknown',
      windowMinutes: null,
      used: null,
      remaining: null,
      live: false,
      unavailableReason: 'no_rate_limits_in_logs',
    })
  })

  it('prefers live readings, then the newest readAt within that choice', () => {
    const liveTemplate = available(planWindowsOfCodex(SOURCE_ID, {
      kind: 'read',
      readAt: READ_AT,
      windows: [{ used_percent: 40, window_minutes: 300 }],
    })[0])
    const liveEarlier = { ...liveTemplate, readAt: instant(10), used: 40 }
    const liveLater = { ...liveTemplate, readAt: instant(20), used: 60 }
    const idleNewest = { ...liveTemplate, readAt: instant(30), live: false, used: 90 }
    expect(currentPlanWindow([liveEarlier, idleNewest, liveLater], '5h')).toBe(liveLater)
    expect(currentPlanWindow([idleNewest], '5h')).toBe(idleNewest)
    expect(currentPlanWindow([idleNewest], '7d')).toBeNull()
    expect(currentPlanWindow([], '5h')).toBeNull()
  })
})
