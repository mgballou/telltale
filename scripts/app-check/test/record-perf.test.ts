import { describe, expect, it } from 'vitest'

import type { Mark } from '../../app-check-m1/scan.ts'
import { openMisses, playbackReachedEnd, readerReply } from '../../app-check-m2/record-perf.ts'

describe('record-perf playback completion', () => {
  it('rejects a mid-run pause and accepts a completed play', () => {
    expect(playbackReachedEnd({ playing: false, playheadU: 0.6 })).toBe(false)
    expect(playbackReachedEnd({ playing: true, playheadU: 1 })).toBe(false)
    expect(playbackReachedEnd({ playing: false, playheadU: 1 })).toBe(true)
  })
})

const reply = (at: number, ok: boolean, runId = 'run-a', call = 'getRecordView'): Mark => ({ name: 'runs:record-call', at, detail: { n: 1, call, runId, ok, readerMs: ok ? 40 : null } })

describe('record-perf reader reply', () => {
  it('finds no reply when only a page mark exists', () => {
    expect(readerReply([], 'run-a', 1000)).toBeNull()
    expect(openMisses({ label: 'largest', route: 'palette', needsPalette: true, replyMs: null, frameMs: 500, replyBudget: 2000 })).toEqual(['largest had no successful reader reply after Enter'])
  })

  it('skips a failed reply and times the successful one', () => {
    const found = readerReply([reply(1030, false), reply(3100, true)], 'run-a', 1000)
    expect(found).toEqual({ at: 3100, readerMs: 40 })
    const misses = openMisses({ label: 'largest', route: 'palette', needsPalette: true, replyMs: (found?.at ?? 0) - 1000, frameMs: 2300, replyBudget: 2000 })
    expect(misses).toEqual(['largest reply 2100 ms (budget 2000)'])
  })

  it('ignores replies for another run, another call, or from before the open', () => {
    expect(readerReply([reply(900, true), reply(1100, true, 'run-b'), reply(1200, true, 'run-a', 'getRecordSteps')], 'run-a', 1000)).toBeNull()
  })

  it('passes a fast successful reply and a frame inside its budget', () => {
    expect(openMisses({ label: 'largest', route: 'palette', needsPalette: true, replyMs: 1500, frameMs: 1900, replyBudget: 2000, frameBudget: 2000 })).toEqual([])
    expect(openMisses({ label: 'largest', route: 'palette', needsPalette: true, replyMs: 1500, frameMs: 2100, replyBudget: 2000, frameBudget: 2000 })).toEqual(['largest first full frame 2100 ms (budget 2000)'])
  })

  it('never lets an open by address satisfy the Ctrl+K budget after a palette miss', () => {
    const misses = openMisses({ label: 'largest', route: 'address', needsPalette: true, replyMs: 20, frameMs: 50, replyBudget: 2000, frameBudget: 2000 })
    expect(misses).toHaveLength(1)
    expect(misses[0]).toContain('not listed by Ctrl+K')
  })

  it('judges an address open that needs no palette under its own label', () => {
    expect(openMisses({ label: 'median', route: 'address', needsPalette: false, replyMs: 20, frameMs: 50, replyBudget: 100 })).toEqual([])
    expect(openMisses({ label: 'median', route: 'address', needsPalette: false, replyMs: 150, frameMs: 50, replyBudget: 100 })).toEqual(['median by address reply 150 ms (budget 100)'])
    expect(openMisses({ label: 'median', route: 'address', needsPalette: false, replyMs: null, frameMs: 50, replyBudget: 100 })).toEqual(['median by address had no successful reader reply after navigation'])
  })
})
