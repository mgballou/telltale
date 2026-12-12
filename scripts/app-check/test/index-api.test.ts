import { describe, expect, it } from 'vitest'

import type { Mark } from '../../app-check-m1/scan.ts'
import type { Manifest } from '../../app-check-m2/corpus.ts'
import { assertCorpusMatches, assertTimedReplies, brushForFirstDay } from '../../app-check-m2/index-api.ts'

const manifest: Manifest = {
  runs: 3,
  byRunner: { claude_code: 3, codex: 0, agy: 0 },
  projects: 1,
  files: 4,
  transcripts: 4,
  subAgents: 1,
  bytes: 0,
  roots: [
    { source: 'host-a', runner: 'claude_code', path: 'host-a/claude', runs: 2 },
    { source: 'host-b', runner: 'claude_code', path: 'host-b/claude', runs: 1 },
  ],
  rivers: [],
}

const rows = [
  { sourceLabel: 'host-a', runner: 'claude_code', fileFingerprints: ['a', 'b'] },
  { sourceLabel: 'host-a', runner: 'claude_code', fileFingerprints: ['c'] },
  { sourceLabel: 'host-b', runner: 'claude_code', fileFingerprints: ['d'] },
]

const mark = (detail: Record<string, unknown>): Mark => ({ name: 'test', detail } as Mark)

describe('index API budget assertions', () => {
  it('rejects a corpus missing a transcript even when all runs remain', () => {
    const incomplete = rows.map((row, i) => i === 0 ? { ...row, fileFingerprints: ['a'] } : row)
    expect(() => assertCorpusMatches(manifest, incomplete)).toThrow(/transcripts/)
  })

  it('rejects a corpus missing every run for one label', () => {
    const relabeled = rows.map((row) => ({ ...row, sourceLabel: 'host-a' }))
    expect(() => assertCorpusMatches(manifest, relabeled)).toThrow(/runs by label/)
  })

  it.each(['range', 'source filter'])('rejects an earlier failed %s sample', (batch) => {
    const marks = Array.from({ length: 20 }, (_, i) => mark({
      cached: false,
      ok: i === 4 ? false : true,
      elapsed: 12,
      error: i === 4 ? { kind: 'invalid-request' } : undefined,
    }))
    expect(() => assertTimedReplies(marks, 20)).toThrow(/reply failed/)
    expect(batch).toBeTruthy()
  })

  it('accepts a one-day brush for a same-day profile', () => {
    const start = Date.UTC(2032, 6, 20)
    expect(brushForFirstDay([start], start + 12 * 60 * 60_000)).toEqual({ start, end: start + 12 * 60 * 60_000 })
  })
})
