import { describe, expect, it } from 'vitest'

import { playbackReachedEnd } from '../../app-check-m2/record-perf.ts'

describe('record-perf playback completion', () => {
  it('rejects a mid-run pause and accepts a completed play', () => {
    expect(playbackReachedEnd({ playing: false, playheadU: 0.6 })).toBe(false)
    expect(playbackReachedEnd({ playing: true, playheadU: 1 })).toBe(false)
    expect(playbackReachedEnd({ playing: false, playheadU: 1 })).toBe(true)
  })
})
