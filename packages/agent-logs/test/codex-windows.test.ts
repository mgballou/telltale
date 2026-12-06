import { describe, expect, it } from 'vitest'

import {
  codexBudgetOf,
  codexWeekOf,
  codexWindowPercent,
  codexWindowsOf,
} from '../src/codex-windows.js'
import { instant } from '../src/primitives.js'

describe('a Codex account spends against two clocks', () => {
  const TONIGHT = {
    reading: {},
    windows: [
      { window_minutes: 300, used_percent: 11, reset: false },
      { window_minutes: 10_080, used_percent: 95, reset: false },
    ],
  }

  it('takes the highest window, not the five-hour one', () => {
    expect(codexWindowPercent(TONIGHT)).toEqual({ percent: 95 })
  })

  it('reads an overspent account as the 104 it printed, not as a failed read', () => {
    expect(
      codexWindowPercent({
        reading: {},
        windows: [{ window_minutes: 10_080, used_percent: 104, reset: false }],
      }),
    ).toEqual({ percent: 104 })
  })

  it('ignores a window that has reset and keeps the one that has not', () => {
    expect(
      codexWindowPercent({
        reading: {},
        windows: [
          { window_minutes: 300, used_percent: 11, reset: true },
          { window_minutes: 10_080, used_percent: 95, reset: false },
        ],
      }),
    ).toEqual({ percent: 95 })
  })

  it('reads every window reset as nothing spent, which is not nothing read', () => {
    expect(
      codexWindowPercent({
        reading: {},
        windows: [{ window_minutes: 300, used_percent: 40, reset: true }],
      }),
    ).toEqual({ percent: null })
  })

  it('answers nothing at all when the print names no usable window', () => {
    expect(codexWindowPercent({ reading: {}, windows: [] })).toBeNull()
    expect(codexWindowPercent({ reading: {}, windows: [{ window_minutes: 300 }] })).toBeNull()
    expect(codexWindowPercent({ reading: null })).toBeNull()
  })
})

describe('codexWeekOf', () => {
  it('reads the seven-day window and turns its reset from seconds to milliseconds', () => {
    expect(
      codexWeekOf({
        windows: [
          { window_minutes: 300, used_percent: 47, resets_at: 1_790_845_526 },
          { window_minutes: 10_080, used_percent: 20, resets_at: 1_791_067_236 },
        ],
      }),
    ).toEqual({ week: 20, weekResetsAt: 1_791_067_236_000 })
  })

  it('is null for a print with no live seven-day window, and carries no reset it was not given', () => {
    expect(codexWeekOf({ windows: [{ window_minutes: 300, used_percent: 47 }] })).toBeNull()
    expect(
      codexWeekOf({ windows: [{ window_minutes: 10_080, used_percent: 20, reset: true }] }),
    ).toBeNull()
    expect(codexWeekOf({ windows: [{ window_minutes: 10_080, used_percent: 20 }] })).toEqual({
      week: 20,
      weekResetsAt: null,
    })
  })
})

describe('FM-US-08 weekly reading and reset handling', () => {
  it('reads the weekly window and its reset instead of reporting no week', () => {
    expect(
      codexWeekOf({
        windows: [
          { window_minutes: 300, used_percent: 47, resets_at: 1_790_845_526 },
          { window_minutes: 10_080, used_percent: 20, resets_at: 1_791_067_236 },
        ],
      }),
    ).toEqual({ week: 20, weekResetsAt: 1_791_067_236_000 })
  })
})

it('uses the tighter Codex window and preserves the provider reset time', () => {
  const reading = codexBudgetOf({
    windows: [
      { window_minutes: 300, used_percent: 12 },
      { window_minutes: 10_080, used_percent: 83, resets_at: 1_794_200_000 },
    ],
  })

  expect(reading).toEqual({ percent: 83, week: 83, weekResetsAt: instant(1_794_200_000_000) })
})

describe('codexWindowsOf', () => {
  it('surfaces a 43200-minute window as other', () => {
    expect(codexWindowsOf({ windows: [{ window_minutes: 43_200, used_percent: 21 }] })).toEqual([
      { minutes: 43_200, kind: 'other', used: 21, resetsAt: null },
    ])
  })

  it('omits reset windows and preserves usage above 100', () => {
    expect(
      codexWindowsOf({
        windows: [
          { window_minutes: 300, used_percent: 50, reset: true },
          { window_minutes: 10_080, used_percent: 130 },
        ],
      }),
    ).toEqual([{ minutes: 10_080, kind: 'seven-day', used: 130, resetsAt: null }])
  })

  it('uses null when a live window has no reset time', () => {
    expect(codexWindowsOf({ windows: [{ window_minutes: 300, used_percent: 9 }] })).toEqual([
      { minutes: 300, kind: 'five-hour', used: 9, resetsAt: null },
    ])
  })
})
