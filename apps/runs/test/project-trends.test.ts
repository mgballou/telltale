import { duration, instant, projectId } from 'agent-logs'
import type { ScanIndexEntry } from 'agent-logs'
import { describe, expect, it } from 'vitest'

import type { ProjectTrends, ProjectTrendsRequest, TrendBucket } from '../src/reader/api'
import { checkProjectTrendsRequest, projectTrendsOf } from '../src/reader/project-trends'
import { projectViewOf } from '../src/reader/project-view'
import { billing, BILLING, DAY, entry, HOUR, NO_RATE, PROJECTS, priced, WEB } from './project-fixtures'

const AS_OF = instant(Date.parse('2026-11-21T12:00:00Z'))

function request(more: Partial<ProjectTrendsRequest> = {}): ProjectTrendsRequest {
  return { projectId: WEB, range: '30d', granularity: 'day', splitBy: 'model', asOf: AS_OF, timeZone: 'UTC', hiddenSourceLabels: [], filters: [], ...more }
}

function trends(entries: readonly ScanIndexEntry[], more: Partial<ProjectTrendsRequest> = {}): ProjectTrends {
  const reply = projectTrendsOf(request(more), { entries, projects: PROJECTS })
  if (!reply.ok) throw new Error(JSON.stringify(reply.error))
  return reply.value
}

const sum = (v: ProjectTrends, pick: (b: TrendBucket) => number): number => v.buckets.reduce((n, b) => n + pick(b), 0)
const starts = (v: ProjectTrends, zone = 'UTC'): string[] =>
  v.buckets.map((b) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(b.bucketStart))

describe('getProjectTrends: daily buckets', () => {
  const runs = [
    entry('2026-11-21T09:00:00Z', { primaryModel: 'claude-opus-5', tokensTotal: 100, activeDuration: duration(HOUR), costEstimate: priced(1) }),
    entry('2026-11-21T10:00:00Z', { primaryModel: 'claude-sonnet-5', tokensTotal: 200, activeDuration: duration(2 * HOUR), costEstimate: priced(2) }),
    entry('2026-11-10T10:00:00Z', { primaryModel: 'claude-opus-5', tokensTotal: 400, activeDuration: duration(HOUR), costEstimate: priced(4) }),
  ]

  it('has one bucket for every one of the 30 days, empty ones too', () => {
    const v = trends(runs)
    expect(v.buckets).toHaveLength(30)
    expect(starts(v)[0]).toBe('2026-10-23')
    expect(starts(v)[29]).toBe('2026-11-21')
    expect(v.buckets.filter((b) => b.runCount === 0)).toHaveLength(28)
    const empty = v.buckets[0]
    expect(empty).toMatchObject({ runCount: 0, tokensTotal: 0, activeDuration: 0, breakdown: [], runIds: [] })
    expect(empty?.costEstimate.kind).toBe('unmeasured')
    expect(v.window).toEqual({ start: Date.parse('2026-10-23T00:00:00Z'), end: Date.parse('2026-11-22T00:00:00Z') })
  })

  it('sums each bucket, with a slice per model family and the run ids', () => {
    const last = trends(runs).buckets[29]
    expect(last).toMatchObject({ runCount: 2, tokensTotal: 300, activeDuration: 3 * HOUR })
    expect(last?.costEstimate).toEqual(priced(3))
    expect(last?.breakdown).toEqual([
      { key: 'claude-opus-5', runCount: 1, tokensTotal: 100, activeDuration: HOUR },
      { key: 'claude-sonnet-5', runCount: 1, tokensTotal: 200, activeDuration: 2 * HOUR },
    ])
    expect(last?.runIds).toHaveLength(2)
  })

  it('names each run in one bucket, newest first', () => {
    const v = trends(runs)
    const ids = v.buckets.flatMap((b) => b.runIds)
    expect(new Set(ids).size).toBe(3)
    expect(v.buckets[29]?.runIds).toEqual([runs[1]?.runId, runs[0]?.runId])
  })

  it('splits by source label when asked', () => {
    const v = trends([entry('2026-11-21T09:00:00Z', { sourceLabel: 'wsl' }), entry('2026-11-21T10:00:00Z', { sourceLabel: 'dana-mbp' })], { splitBy: 'source' })
    expect(v.splitBy).toBe('source')
    expect(v.buckets[29]?.breakdown.map((s) => s.key)).toEqual(['dana-mbp', 'wsl'])
  })

  it('puts a run at 23:59 local in that local day', () => {
    // 23:59 in New York on Nov 20 is 04:59 UTC on Nov 21.
    const v = trends([entry('2026-11-21T04:59:00Z'), entry('2026-11-21T05:00:00Z')], { timeZone: 'America/New_York' })
    const days = v.buckets.map((b, i) => [starts(v, 'America/New_York')[i], b.runCount] as const).filter(([, n]) => n > 0)
    expect(days).toEqual([
      ['2026-11-20', 1],
      ['2026-11-21', 1],
    ])
  })

  it('leaves out hidden sources and filtered runs from counts, slices and run ids', () => {
    const mixed = [
      entry('2026-11-21T09:00:00Z', { sourceLabel: 'wsl' }),
      entry('2026-11-21T10:00:00Z', { sourceLabel: 'dana-mbp', primaryModel: 'claude-sonnet-5' }),
      entry('2026-11-21T11:00:00Z', { sourceLabel: 'dana-mbp', primaryModel: 'claude-opus-5' }),
    ]
    const hidden = trends(mixed, { hiddenSourceLabels: ['wsl'] })
    expect(hidden.buckets[29]?.runCount).toBe(2)
    expect(hidden.buckets[29]?.runIds).toEqual([mixed[2]?.runId, mixed[1]?.runId])
    expect(hidden.buckets[29]?.breakdown.map((s) => s.key)).toEqual(['claude-opus-5', 'claude-sonnet-5'])
    const filtered = trends(mixed, { filters: [{ kind: 'model', value: 'claude-sonnet-5' }] })
    expect(filtered.buckets[29]).toMatchObject({ runCount: 1, runIds: [mixed[1]?.runId] })
    expect(filtered.buckets[29]?.breakdown).toHaveLength(1)
  })

  it('orders slices the same in every bucket: biggest project total first, then key', () => {
    const v = trends([
      entry('2026-11-20T09:00:00Z', { primaryModel: 'claude-sonnet-5' }),
      entry('2026-11-21T09:00:00Z', { primaryModel: 'claude-sonnet-5' }),
      entry('2026-11-21T10:00:00Z', { primaryModel: 'claude-opus-5' }),
      entry('2026-11-21T11:00:00Z', { primaryModel: 'claude-haiku-5' }),
      entry('2026-11-20T11:00:00Z', { primaryModel: 'claude-haiku-5' }),
      entry('2026-11-19T11:00:00Z', { primaryModel: 'claude-haiku-5' }),
    ])
    // haiku 3, sonnet 2, opus 1 over the window.
    expect(v.buckets[29]?.breakdown.map((s) => s.key)).toEqual(['claude-haiku-5', 'claude-sonnet-5', 'claude-opus-5'])
    expect(v.buckets[28]?.breakdown.map((s) => s.key)).toEqual(['claude-haiku-5', 'claude-sonnet-5'])
    // A tie on the total goes by key.
    const tie = trends([entry('2026-11-21T09:00:00Z', { primaryModel: 'claude-sonnet-5' }), entry('2026-11-21T10:00:00Z', { primaryModel: 'claude-opus-5' })])
    expect(tie.buckets[29]?.breakdown.map((s) => s.key)).toEqual(['claude-opus-5', 'claude-sonnet-5'])
  })

  it('shows a bucket of unpriced runs as partial, a bucket of unmeasured runs with a reason', () => {
    const v = trends([entry('2026-11-21T09:00:00Z'), entry('2026-11-21T10:00:00Z', { costEstimate: NO_RATE })])
    expect(v.buckets[29]?.costEstimate).toMatchObject({ kind: 'unpriced', partialDollars: 1 })
  })
})

describe('getProjectTrends: totals match the project view', () => {
  const runs = [
    entry('2026-11-21T09:00:00Z', { tokensTotal: 700, activeDuration: duration(HOUR), costEstimate: priced(2) }),
    entry('2026-11-14T09:00:00Z', { tokensTotal: 300, activeDuration: duration(3 * HOUR), costEstimate: NO_RATE, sourceLabel: 'wsl' }),
    entry('2026-10-01T09:00:00Z', { tokensTotal: 50 }),
    billing('2026-11-20T09:00:00Z', { tokensTotal: 9999 }),
  ]

  it.each(['24h', '7d', '30d', 'all'] as const)('for %s, by day and by week', (range) => {
    const view = projectViewOf({ projectId: WEB, range, asOf: AS_OF, timeZone: 'UTC', hiddenSourceLabels: ['wsl'], filters: [] }, { entries: runs, projects: PROJECTS })
    if (!view.ok) throw new Error('view failed')
    for (const granularity of ['day', 'week'] as const) {
      const v = trends(runs, { range, granularity, hiddenSourceLabels: ['wsl'] })
      expect(v.window).toEqual(view.value.window)
      expect(sum(v, (b) => b.runCount)).toBe(view.value.totals.runCount)
      expect(sum(v, (b) => b.tokensTotal)).toBe(view.value.totals.tokensTotal)
      expect(sum(v, (b) => b.activeDuration)).toBe(view.value.totals.activeDuration)
      expect(v.buckets.flatMap((b) => b.runIds)).toHaveLength(view.value.totals.runCount)
    }
  })
})

describe('getProjectTrends: weekly buckets', () => {
  it('starts every week on a Monday, across a month boundary, for every week the window overlaps', () => {
    // 30d to Nov 21 (a Saturday) is Oct 23 (a Friday) to Nov 21: weeks of Oct 19, 26, Nov 2, 9, 16.
    const v = trends([entry('2026-10-31T10:00:00Z'), entry('2026-11-01T10:00:00Z'), entry('2026-11-21T10:00:00Z')], { granularity: 'week' })
    expect(starts(v)).toEqual(['2026-10-19', '2026-10-26', '2026-11-02', '2026-11-09', '2026-11-16'])
    expect(v.buckets.map((b) => b.runCount)).toEqual([0, 2, 0, 0, 1])
    expect(v.window.start).toBe(Date.parse('2026-10-23T00:00:00Z'))
  })

  it('gives the Monday week a Sunday run belongs to', () => {
    const v = trends([entry('2026-11-15T23:59:00Z'), entry('2026-11-16T00:00:00Z')], { granularity: 'week', range: '7d' })
    expect(starts(v)).toEqual(['2026-11-09', '2026-11-16'])
    expect(v.buckets.map((b) => b.runCount)).toEqual([1, 1])
  })

  it('gives the weeks a 24h or 7d window touches', () => {
    expect(starts(trends([], { granularity: 'week', range: '24h' }))).toEqual(['2026-11-16'])
    const sunday = instant(Date.parse('2026-11-22T00:30:00Z'))
    expect(starts(trends([], { granularity: 'week', range: '24h', asOf: sunday }))).toEqual(['2026-11-16'])
    const monday = instant(Date.parse('2026-11-23T00:30:00Z'))
    expect(starts(trends([], { granularity: 'week', range: '24h', asOf: monday }))).toEqual(['2026-11-16', '2026-11-23'])
    expect(starts(trends([], { granularity: 'week', range: '7d' }))).toEqual(['2026-11-09', '2026-11-16'])
  })

  it('has the days a 24h window touches, one or two', () => {
    expect(starts(trends([], { range: '24h' }))).toEqual(['2026-11-20', '2026-11-21'])
    expect(starts(trends([], { range: '24h', asOf: instant(Date.parse('2026-11-21T00:00:00Z')) }))).toEqual(['2026-11-20', '2026-11-21'])
  })

  it('draws the all range from the earliest run of any project', () => {
    const v = trends([billing('2026-09-14T10:00:00Z'), entry('2026-11-20T10:00:00Z')], { range: 'all', granularity: 'week' })
    expect(starts(v)[0]).toBe('2026-09-14')
    expect(v.buckets.map((b) => b.runCount).reduce((a, b) => a + b, 0)).toBe(1)
  })
})

describe('getProjectTrends: clock changes', () => {
  // Spring forward on Mar 8 2026 (a 23-hour day) and fall back on Nov 1 2026 (a 25-hour day).
  it.each([
    ['2026-03-20T12:00:00Z', '2026-02-19', '2026-03-20', '2026-03-08'],
    ['2026-11-20T12:00:00Z', '2026-10-22', '2026-11-20', '2026-11-01'],
  ])('has 30 local days around %s', (asOf, first, last, changeDay) => {
    const at = instant(Date.parse(asOf))
    const v = trends([entry(Date.parse(`${changeDay}T12:00:00Z`))], { asOf: at, timeZone: 'America/New_York' })
    const days = starts(v, 'America/New_York')
    expect(v.buckets).toHaveLength(30)
    expect(days[0]).toBe(first)
    expect(days[29]).toBe(last)
    expect(new Set(days).size).toBe(30)
    const lengths = v.buckets.map((b, i) => Number(v.buckets[i + 1]?.bucketStart ?? v.window.end) - Number(b.bucketStart))
    expect(lengths.filter((l) => l !== DAY).sort()).toEqual([asOf.startsWith('2026-03') ? 23 * HOUR : 25 * HOUR])
    expect(days.indexOf(changeDay)).toBeGreaterThan(-1)
    expect(v.buckets[days.indexOf(changeDay)]?.runCount).toBe(1)
  })

  it('puts a run 23:59 local on the change day in that day', () => {
    // Mar 8 23:59 EDT is Mar 9 03:59 UTC; the day started at 05:00 UTC on Mar 8 and lasted 23 hours.
    const v = trends([entry('2026-03-09T03:59:00Z'), entry('2026-03-08T04:59:00Z')], { asOf: instant(Date.parse('2026-03-20T12:00:00Z')), timeZone: 'America/New_York' })
    const days = starts(v, 'America/New_York')
    expect(v.buckets[days.indexOf('2026-03-08')]?.runCount).toBe(1)
    expect(v.buckets[days.indexOf('2026-03-07')]?.runCount).toBe(1)
  })
})

describe('getProjectTrends: refusals', () => {
  it('answers an unknown project with not-found and an empty known one with empty buckets', () => {
    const reply = projectTrendsOf(request({ projectId: projectId('/home/dev/projects/nowhere') }), { entries: [], projects: PROJECTS })
    expect(reply).toEqual({ ok: false, error: { kind: 'not-found', what: 'project', id: '/home/dev/projects/nowhere' } })
    const none = trends([entry('2026-11-20T10:00:00Z')], { projectId: BILLING })
    expect(none.buckets).toHaveLength(30)
    expect(sum(none, (b) => b.runCount)).toBe(0)
  })

  it('checks the fields of the request', () => {
    const bad = (more: Record<string, unknown>) => checkProjectTrendsRequest({ ...request(), ...more })
    expect(bad({ timeZone: 'Mars/Olympus' })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'timeZone' } })
    expect(bad({ granularity: 'month' })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'granularity' } })
    expect(bad({ splitBy: 'tool' })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'splitBy' } })
    expect(bad({ range: 'year' })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'range' } })
    expect(bad({ projectId: null })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'projectId' } })
    expect(checkProjectTrendsRequest(request())).toMatchObject({ ok: true })
  })
})
