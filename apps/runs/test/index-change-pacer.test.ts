import { afterEach, describe, expect, it, vi } from 'vitest'

import { watchIndexChanges } from '../src/reader/index-change-pacer'
import { INDEX_CHANGED_GAP_MS } from '../src/reader/service'

afterEach(() => vi.useRealTimers())

describe('watchIndexChanges', () => {
  it('retries an early one-second tick for the remaining gap while the index keeps changing', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(0))
    expect(INDEX_CHANGED_GAP_MS).toBe(1000)
    let clockOffset = 0
    let lastChangedAt = 0
    let stamp = 1
    const sentAt: number[] = []
    const clock = (): number => Date.now() - clockOffset
    const stop = watchIndexChanges(clock, () => lastChangedAt, () => String(stamp), () => {
      lastChangedAt = clock()
      sentAt.push(Date.now())
      stamp += 1
    }, INDEX_CHANGED_GAP_MS)
    stamp += 1

    try {
      await vi.advanceTimersByTimeAsync(1000)
      expect(sentAt).toEqual([1000])

      // The interval wakes at wall time 2000, but the monotonic clock reads 1999.
      clockOffset = 1
      await vi.advanceTimersByTimeAsync(1000)
      expect(sentAt).toEqual([1000])

      await vi.advanceTimersByTimeAsync(1)
      expect(sentAt).toEqual([1000, 2001])

      await vi.advanceTimersByTimeAsync(1000)
      expect(sentAt).toEqual([1000, 2001, 3001])
      expect(sentAt.slice(1).map((at, i) => at - (sentAt[i] ?? 0))).toEqual([1001, 1000])
    } finally {
      stop()
    }
  })
})
