import { describe, expect, it } from 'vitest'

import { drawnWaitCount } from '../../app-check-m2/step-detail.ts'

describe('step-detail wait frame selection', () => {
  it('uses the waits from the run on screen when two runs have different counts', () => {
    const first = { detail: { runId: 'fixture:run-a', waitGaps: [{ id: 'a-1' }], waitsInBreaks: [] } }
    const second = { detail: { runId: 'fixture:run-b', waitGaps: [{ id: 'b-1' }, { id: 'b-2' }], waitsInBreaks: [{ id: 'b-3' }] } }

    expect(drawnWaitCount(first, 'fixture:run-a')).toBe(1)
    expect(drawnWaitCount(second, 'fixture:run-b')).toBe(3)
    expect(() => drawnWaitCount(first, 'fixture:run-b')).toThrow('different run')
  })
})
