import { describe, expect, it } from 'vitest'

import type { Mark } from '../../app-check-m1/scan.ts'
import type { Manifest } from '../../app-check-m2/corpus.ts'
import { assertBrushCoverage, assertCorpusMatches, assertIndexReplyBatch, assertRangeCoverage, brushForFirstDay } from '../../app-check-m2/index-api.ts'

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
  { sourceLabel: 'host-a', runner: 'claude_code', startedAt: Date.UTC(2026, 11, 3, 11), fileFingerprints: ['a', 'b'] },
  { sourceLabel: 'host-a', runner: 'claude_code', startedAt: Date.UTC(2026, 11, 2, 11), fileFingerprints: ['c'] },
  { sourceLabel: 'host-b', runner: 'claude_code', startedAt: Date.UTC(2026, 10, 15, 11), fileFingerprints: ['d'] },
]

const mark = (detail: Record<string, unknown>): Mark => ({ name: 'test', detail } as Mark)

// `apps/runs/test/budget-runners.test.tsx` runs the whole check over real reader replies.
describe('index API budget assertions', () => {
  it('rejects a corpus missing a transcript even when all runs remain', () => {
    const incomplete = rows.map((row, i) => i === 0 ? { ...row, fileFingerprints: ['a'] } : row)
    expect(() => assertCorpusMatches(manifest, incomplete)).toThrow(/transcripts/)
  })

  it('rejects a corpus missing every run for one label', () => {
    const relabeled = rows.map((row) => ({ ...row, sourceLabel: 'host-a' }))
    expect(() => assertCorpusMatches(manifest, relabeled)).toThrow(/runs by label/)
  })

  it.each([
    ['getIndexView 7d', true],
    ['source filter 1', true],
  ] as const)('rejects an earlier failed sample in the %s runner batch', (step, cached) => {
    const marks = Array.from({ length: 20 }, (_, i) => mark({
      cached: false,
      ok: i === 4 ? false : true,
      elapsed: 12,
      error: i === 4 ? { kind: 'invalid-request' } : undefined,
    }))
    expect(() => assertIndexReplyBatch(step, marks, 20, cached)).toThrow(new RegExp(`${step}: A reply failed`))
  })

  it('accepts a one-day brush for a same-day profile', () => {
    const start = new Date(2032, 6, 20).getTime()
    expect(brushForFirstDay([start], start + 12 * 60 * 60_000)).toEqual({ start, end: start + 12 * 60 * 60_000 })
  })

  it('rejects a failed cached repeat in the range runner batch after successful uncached samples', () => {
    const marks = [...Array.from({ length: 20 }, () => mark({ cached: false, ok: true, elapsed: 12 })), mark({ cached: true, ok: false, elapsed: 0 })]
    expect(() => assertIndexReplyBatch('getIndexView 7d', marks, 20, true)).toThrow(/getIndexView 7d: The cached repeat failed/)
  })

  it('checks measured all-range runs and every source group against the manifest', () => {
    const asOf = Date.UTC(2026, 11, 3, 12)
    const complete = { ok: true, runs: 3, visibleRuns: 3, groups: manifest.roots.map((root) => ({ label: root.source, runCount: root.runs })), dailyDates: [] }
    expect(() => assertRangeCoverage(manifest, rows, complete, 'all', asOf, 'UTC')).not.toThrow()
    expect(() => assertRangeCoverage(manifest, rows, { ...complete, runs: 2 }, 'all', asOf, 'UTC')).toThrow(/all range/)
    expect(() => assertRangeCoverage(manifest, rows, { ...complete, visibleRuns: 2 }, 'all', asOf, 'UTC')).toThrow(/all range.*runs and 2 visible/)
    expect(() => assertRangeCoverage(manifest, rows, { ...complete, groups: [{ label: 'host-a', runCount: 2 }] }, 'all', asOf, 'UTC')).toThrow(/Source group counts/)
    const recent = { ...complete, runs: 1, visibleRuns: 1, groups: [{ label: 'host-a', runCount: 1 }] }
    expect(() => assertRangeCoverage(manifest, rows, recent, '24h', asOf, 'UTC')).not.toThrow()
    expect(() => assertRangeCoverage(manifest, rows, { ...recent, visibleRuns: 0 }, '24h', asOf, 'UTC')).toThrow(/24h range is empty/)
  })

  it('validates full totals at the reader calendar boundary on the Sydney fallback date', () => {
    const asOf = Date.parse('2026-04-05T12:00:00.000Z')
    const lateLocalRun = Date.parse('2026-04-04T14:30:00.000Z') // 00:30 on the 25-hour day
    const fallbackRows = [
      { sourceLabel: 'host-a', startedAt: lateLocalRun },
      { sourceLabel: 'host-a', startedAt: Date.parse('2026-04-04T14:45:00.000Z') },
    ]
    const fullReply = { ok: true, runs: 2, visibleRuns: 2, groups: [{ label: 'host-a', runCount: 2 }], dailyDates: [] }
    expect(() => assertRangeCoverage({ ...manifest, runs: 2 }, fallbackRows, fullReply, '7d', asOf, 'Australia/Sydney')).not.toThrow()
    expect(() => assertRangeCoverage({ ...manifest, runs: 2 }, fallbackRows, { ...fullReply, runs: 1, visibleRuns: 1, groups: [{ label: 'host-a', runCount: 1 }] }, '7d', asOf, 'Australia/Sydney')).toThrow(/7d range reports/)
  })

  it('uses the reader boundary when Santiago skips local midnight', () => {
    const asOf = Date.parse('2026-09-12T16:00:00.000Z')
    const rowsAtTransition = [
      { sourceLabel: 'host-a', startedAt: Date.parse('2026-09-06T04:30:00.000Z') },
      { sourceLabel: 'host-a', startedAt: Date.parse('2026-09-12T15:30:00.000Z') },
    ]
    const actual = { ok: true, runs: 2, visibleRuns: 2, groups: [{ label: 'host-a', runCount: 2 }], dailyDates: [] }
    expect(() => assertRangeCoverage({ ...manifest, runs: 2 }, rowsAtTransition, actual, '7d', asOf, 'America/Santiago')).not.toThrow()
    expect(() => assertRangeCoverage({ ...manifest, runs: 2 }, rowsAtTransition, { ...actual, runs: 1 }, '7d', asOf, 'America/Santiago')).toThrow(/7d range reports/)
    expect(() => assertRangeCoverage({ ...manifest, runs: 2 }, rowsAtTransition, { ...actual, visibleRuns: 1 }, '7d', asOf, 'America/Santiago')).toThrow(/7d range reports/)
  })

  it('uses local calendar midnight across the daylight-saving fallback', () => {
    const previous = process.env['TZ']
    process.env['TZ'] = 'America/New_York'
    try {
      const start = new Date(2026, 10, 1).getTime()
      const asOf = new Date(2026, 10, 1, 23, 59).getTime()
      const lateRun = new Date(2026, 10, 1, 23, 30).getTime()
      const brush = brushForFirstDay([start], asOf)
      expect(brush).toEqual({ start, end: asOf })
      expect(lateRun).toBeGreaterThanOrEqual(brush?.start ?? Infinity)
      expect(lateRun).toBeLessThan(brush?.end ?? -Infinity)
    } finally {
      if (previous === undefined) delete process.env['TZ']
      else process.env['TZ'] = previous
    }
  })

  it('rejects a brush replay that drops a late run on the 25-hour fallback day', () => {
    const start = Date.parse('2026-11-01T04:00:00.000Z')
    const lateRun = Date.parse('2026-11-02T04:30:00.000Z')
    const brush = { start, end: Date.parse('2026-11-02T05:00:00.000Z') }
    const rows = [{ startedAt: lateRun }]
    expect(() => assertBrushCoverage(rows, { ok: true, brushRange: brush, visibleRuns: 1 }, brush)).not.toThrow()
    expect(() => assertBrushCoverage(rows, { ok: true, brushRange: brush, visibleRuns: 0 }, brush)).toThrow(/expects 1/)
  })
})
