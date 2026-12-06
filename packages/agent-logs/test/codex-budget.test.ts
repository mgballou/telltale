/**
 * Ported from `orrery/packages/deciding/test/pool-budget.test.ts` (the
 * Codex window tests, lines 592–763) and
 * `orrery/apps/daemon/test/codex-budget.test.ts`. The `codexPoolReading`
 * and `overPoolBudget` tests stay behind with the pool checks they test.
 */

import { describe, expect, it } from 'vitest'

import type { CodexUsagePrint, CodexWindowPrint } from '../src/codex-budget.js'
import {
  codexBudgetOf,
  codexWeekOf,
  codexWindowPercent,
  codexWindowsOf,
  resetInstantOf,
  windowLabel,
} from '../src/codex-budget.js'
import { instant } from '../src/primitives.js'

const READ_AT = instant(Date.UTC(2026, 8, 23, 23, 41))
const print = (windows: readonly CodexWindowPrint[]): CodexUsagePrint => ({
  kind: 'read',
  readAt: READ_AT,
  windows,
})
const NONE: CodexUsagePrint = { kind: 'unavailable', why: 'no session carries a windowed reading' }

/**
 * **The print of 23 September at 23:41, in the shape this reads.** The 5h
 * window was at 11% and the 7d window at **95%**, and the old reader reported
 * 11.
 */
describe('a Codex account spends against two clocks', () => {
  const TONIGHT = print([
    { window_minutes: 300, used_percent: 11, reset: false },
    { window_minutes: 10_080, used_percent: 95, reset: false },
  ])

  it('takes the highest window, not the five-hour one', () => {
    expect(codexWindowPercent(TONIGHT)).toEqual({ kind: 'spent', percent: 95 })
  })

  it('reads an overspent account as the 104 it printed, and not as a failed read', () => {
    expect(
      codexWindowPercent(print([{ window_minutes: 10_080, used_percent: 104, reset: false }])),
    ).toEqual({ kind: 'spent', percent: 104 })
  })

  it('ignores a window that has reset and keeps the one that has not', () => {
    expect(
      codexWindowPercent(
        print([
          { window_minutes: 300, used_percent: 11, reset: true },
          { window_minutes: 10_080, used_percent: 95, reset: false },
        ]),
      ),
    ).toEqual({ kind: 'spent', percent: 95 })
  })

  it('reads every window reset as nothing spent, which is not nothing read', () => {
    expect(
      codexWindowPercent(print([{ window_minutes: 300, used_percent: 40, reset: true }])),
    ).toEqual({ kind: 'reset' })
  })

  it('is unavailable when the print names no usable window, never a zero', () => {
    expect(codexWindowPercent(print([])).kind).toBe('unavailable')
    expect(codexWindowPercent(print([{ window_minutes: 300 }])).kind).toBe('unavailable')
    expect(codexWindowPercent(NONE)).toEqual(NONE)
  })

  it('reads a negative or non-finite figure as no figure', () => {
    expect(codexWindowPercent(print([{ window_minutes: 300, used_percent: -1 }])).kind).toBe(
      'unavailable',
    )
    expect(
      codexWindowPercent(
        print([
          { window_minutes: 300, used_percent: Number.NaN },
          { window_minutes: 10_080, used_percent: 30 },
        ]),
      ),
    ).toEqual({ kind: 'spent', percent: 30 })
  })
})

describe('codexWeekOf', () => {
  it('reads the seven-day window and turns its reset from seconds to milliseconds', () => {
    expect(
      codexWeekOf(
        print([
          { window_minutes: 300, used_percent: 47, resets_at: 1790845526 },
          { window_minutes: 10080, used_percent: 20, resets_at: 1791067236 },
        ]),
      ),
    ).toEqual({ kind: 'read', week: 20, weekResetsAt: 1791067236000 })
  })

  it('is unavailable with no live seven-day window, and carries no reset it was not given', () => {
    expect(codexWeekOf(print([{ window_minutes: 300, used_percent: 47 }])).kind).toBe(
      'unavailable',
    )
    expect(
      codexWeekOf(print([{ window_minutes: 10080, used_percent: 20, reset: true }])).kind,
    ).toBe('unavailable')
    expect(codexWeekOf(print([{ window_minutes: 10080, used_percent: 20 }]))).toEqual({
      kind: 'read',
      week: 20,
      weekResetsAt: null,
    })
    expect(codexWeekOf(NONE)).toEqual(NONE)
  })

  it('does not multiply a reset that is already in milliseconds', () => {
    expect(
      codexWeekOf(print([{ window_minutes: 10080, used_percent: 20, resets_at: 1791067236000 }])),
    ).toEqual({ kind: 'read', week: 20, weekResetsAt: 1791067236000 })
  })
})

describe('resetInstantOf', () => {
  it('reads seconds as seconds and milliseconds as milliseconds', () => {
    expect(resetInstantOf(1_791_067_236)).toBe(1_791_067_236_000)
    expect(resetInstantOf(1_791_067_236_000)).toBe(1_791_067_236_000)
    expect(resetInstantOf(1_791_067_236.4)).toBe(1_791_067_236_400)
  })

  it('reads no reset out of nothing', () => {
    expect(resetInstantOf(undefined)).toBeNull()
    expect(resetInstantOf(Number.NaN)).toBeNull()
    expect(resetInstantOf(-5)).toBeNull()
  })
})

/** A window that is neither 300 nor 10080 minutes. */
describe('codexWindowsOf surfaces every window, whatever its length', () => {
  it('names 5h, 7d and 30d', () => {
    expect(windowLabel(300)).toBe('5h')
    expect(windowLabel(10_080)).toBe('7d')
    expect(windowLabel(43_200)).toBe('30d')
    expect(windowLabel(90)).toBe('90m')
  })

  it('keeps a thirty-day window the week reader does not know', () => {
    const monthly = print([
      { window_minutes: 300, used_percent: 12, resets_at: 1_794_200_000 },
      { window_minutes: 43_200, used_percent: 61, resets_at: 1_795_000_000 },
    ])
    expect(codexWindowsOf(monthly)).toEqual([
      { window: '5h', windowMinutes: 300, used: 12, resetAt: 1_794_200_000_000, live: true },
      { window: '30d', windowMinutes: 43_200, used: 61, resetAt: 1_795_000_000_000, live: true },
    ])
    expect(codexWeekOf(monthly).kind).toBe('unavailable')
    expect(codexWindowPercent(monthly)).toEqual({ kind: 'spent', percent: 61 })
  })

  it('keeps a window with no length as unknown, and a reset one as not live', () => {
    expect(
      codexWindowsOf(
        print([
          { used_percent: 5 },
          { window_minutes: 300, used_percent: 40, reset: true },
          { window_minutes: 300 },
        ]),
      ),
    ).toEqual([
      { window: 'unknown', windowMinutes: null, used: 5, resetAt: null, live: true },
      { window: '5h', windowMinutes: 300, used: 40, resetAt: null, live: false },
    ])
  })

  it('has no windows for no print', () => {
    expect(codexWindowsOf(NONE)).toEqual([])
  })
})

describe('codexBudgetOf', () => {
  it('uses the tighter Codex window and keeps the provider reset time', () => {
    const reading = codexBudgetOf(
      print([
        { window_minutes: 300, used_percent: 12 },
        { window_minutes: 10_080, used_percent: 83, resets_at: 1_794_200_000 },
      ]),
    )

    expect(reading).toMatchObject({
      kind: 'spent',
      percent: 83,
      readAt: READ_AT,
      week: { kind: 'read', week: 83, weekResetsAt: instant(1_794_200_000_000) },
    })
    expect(reading.kind === 'spent' ? reading.windows.map((w) => w.window) : []).toEqual([
      '5h',
      '7d',
    ])
  })

  it('carries an unavailable week beside a live five-hour figure', () => {
    expect(codexBudgetOf(print([{ window_minutes: 300, used_percent: 12 }]))).toMatchObject({
      kind: 'spent',
      percent: 12,
      week: { kind: 'unavailable' },
    })
  })

  it('reads all windows reset as reset, not as zero', () => {
    expect(
      codexBudgetOf(print([{ window_minutes: 300, used_percent: 40, reset: true }])),
    ).toMatchObject({ kind: 'reset', readAt: READ_AT })
  })

  it('passes no reading through as unavailable, with its reason', () => {
    expect(codexBudgetOf(NONE)).toEqual(NONE)
    expect(codexBudgetOf(print([]))).toEqual({
      kind: 'unavailable',
      why: 'the reading named no window',
    })
  })
})
