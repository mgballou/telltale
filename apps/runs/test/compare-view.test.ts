import { absPath, dollars, duration, instant, PRICES_VERSION, projectId, runId, sourceId } from 'agent-logs'
import type { CostEstimate, Project, ScanIndexEntry, ToolCategory } from 'agent-logs'
import { describe, expect, it } from 'vitest'

import type { CompareMetric, CompareView, CompareViewRequest, DateRangeValue } from '../src/reader/api'
import { baselineBefore, checkCompareViewRequest, compareViewOf } from '../src/reader/compare-view'

const HOUR = 3_600_000
const DAY = 24 * HOUR

const priced = (n: number): CostEstimate => ({ kind: 'priced', dollars: dollars(n), priceTableVersion: PRICES_VERSION })
const NO_RATE: CostEstimate = { kind: 'unpriced', priceTableVersion: PRICES_VERSION, unpricedModels: ['made-up-model'], why: 'no published rate for made-up-model' }
const NO_USAGE: CostEstimate = { kind: 'unmeasured', priceTableVersion: PRICES_VERSION, why: 'no token usage to price' }

const WEB = projectId('/home/dev/projects/web-app')
const BILLING = projectId('/home/dev/projects/billing-api')

const tools = (more: Partial<Record<ToolCategory, number>> = {}): Record<ToolCategory, number> => ({ Read: 0, Command: 0, Edit: 0, Web: 0, Agent: 0, Other: 0, ...more })

let next = 0
function entry(at: string | number, more: Partial<ScanIndexEntry> = {}): ScanIndexEntry {
  next += 1
  const start = instant(typeof at === 'number' ? at : Date.parse(at))
  return {
    runId: runId(`00000000-0000-4000-8000-${String(next).padStart(12, '0')}`),
    sourceId: sourceId('src-a'),
    sourceLabel: 'dana-mbp',
    projectId: WEB,
    projectName: 'web-app',
    runner: 'claude_code',
    rootFilePath: absPath(`/home/dev/.claude/projects/web-app/run-${String(next)}.jsonl`),
    fileFingerprints: [],
    title: 'Add a retry to the upload step of the nightly job',
    primaryModel: 'claude-opus-5',
    models: [],
    startedAt: start,
    endedAt: instant(Number(start) + 60_000),
    wallDuration: duration(60_000),
    activeDuration: duration(60_000),
    stepCount: 1,
    subAgentCount: 0,
    turnCount: 1,
    waitCount: 0,
    totalWaitDuration: duration(0),
    toolCounts: tools({ Read: 1 }),
    tokens: { kind: 'measured', tokens: { inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 } },
    tokensByModel: [],
    tokensBySession: [[]],
    tokensTotal: 1000,
    costEstimate: priced(1),
    filesTouched: [],
    toolsUsed: ['Read'],
    ...more,
  }
}

const unmeasured = (at: string): ScanIndexEntry => entry(at, { tokens: { kind: 'unmeasured', why: 'no token usage in log' }, tokensTotal: 0, costEstimate: NO_USAGE })

const project = (id: typeof WEB, name: string): Project => ({ id, name, repoRoot: null, worktreePaths: [], galaxyCenter: { x: 0, y: 0 }, galaxyRadius: 10 })
const PROJECTS = [project(WEB, 'web-app'), project(BILLING, 'billing-api')]

const day = (d: string): number => Date.parse(`${d}T00:00:00Z`)
const range = (from: string, to: string): DateRangeValue => ({ start: instant(day(from)), end: instant(day(to)) })
const A = range('2026-11-08', '2026-11-15')
const B = range('2026-11-15', '2026-11-22')

function request(more: Partial<CompareViewRequest> = {}): CompareViewRequest {
  return { scope: 'all', periodA: A, periodB: B, asOf: instant(Date.parse('2026-11-21T12:00:00Z')), timeZone: 'UTC', hiddenSourceLabels: [], filters: [], ...more }
}

function view(entries: readonly ScanIndexEntry[], more: Partial<CompareViewRequest> = {}): CompareView {
  const reply = compareViewOf(request(more), { entries, projects: PROJECTS })
  if (!reply.ok) throw new Error(JSON.stringify(reply.error))
  return reply.value
}

function metric(v: CompareView, key: CompareMetric['key']): CompareMetric {
  const found = v.metrics.find((m) => m.key === key)
  if (found === undefined) throw new Error(`no ${key} metric`)
  return found
}
const deltas = (v: CompareView): (number | null)[] => v.metrics.map((m) => m.deltaPercent)
/** The days of a sparkline that are not zero, as `date value`. */
const days = (m: CompareMetric): string[] => m.dailySparkline.filter((p) => p.value !== 0).map((p) => `${new Date(p.date).toISOString().slice(0, 10)} ${String(p.value)}`)

describe('getCompareView: two equal windows', () => {
  const runs = [
    entry('2026-11-07T23:59:59Z'), // before both
    entry('2026-11-08T00:00:00Z', { activeDuration: duration(HOUR), waitCount: 2, totalWaitDuration: duration(4 * HOUR), tokensTotal: 3000, costEstimate: priced(3) }),
    entry('2026-11-14T23:59:59Z', { activeDuration: duration(HOUR), costEstimate: priced(1) }),
    entry('2026-11-15T00:00:00Z', { activeDuration: duration(HOUR), waitCount: 1, totalWaitDuration: duration(HOUR), tokensTotal: 1000, costEstimate: priced(2) }),
    entry('2026-11-22T00:00:00Z'), // at B's end: out
  ]

  it('splits runs into half-open periods, newest first', () => {
    const v = view(runs)
    expect(v.periodARuns.map((r) => r.startedAt)).toEqual([Date.parse('2026-11-14T23:59:59Z'), day('2026-11-08')])
    expect(v.periodBRuns.map((r) => r.startedAt)).toEqual([day('2026-11-15')])
    expect([v.periodA, v.periodB]).toEqual([A, B])
  })

  it('sums each period', () => {
    const v = view(runs)
    expect(v.summaryA).toEqual({ runCount: 2, tokensTotal: 4000, activeDuration: 2 * HOUR, costEstimate: priced(4), waitCount: 2, totalWaitDuration: 4 * HOUR })
    expect(v.summaryB).toEqual({ runCount: 1, tokensTotal: 1000, activeDuration: HOUR, costEstimate: priced(2), waitCount: 1, totalWaitDuration: HOUR })
  })

  it('reads every change from the baseline to the window under study', () => {
    const v = view(runs)
    expect(v.metrics.map((m) => m.key)).toEqual(['runs', 'tokens', 'active', 'costEstimate', 'waitedOnYou'])
    expect(deltas(v)).toEqual([-50, -75, -50, -50, -75])
    expect(v.metrics.map((m) => m.polarity)).toEqual(['neutral', 'neutral', 'neutral', 'neutral', 'good'])
  })

  it('draws a point a local day from the earlier start to the later end, a quiet day as zero', () => {
    const v = view(runs)
    expect(v.sparkWindow).toEqual(range('2026-11-08', '2026-11-22'))
    for (const m of v.metrics) expect(m.dailySparkline.map((p) => p.date)).toEqual(Array.from({ length: 14 }, (_, i) => day('2026-11-08') + i * DAY))
    expect(days(metric(v, 'runs'))).toEqual(['2026-11-08 1', '2026-11-14 1', '2026-11-15 1'])
    expect(days(metric(v, 'tokens'))).toEqual(['2026-11-08 3000', '2026-11-14 1000', '2026-11-15 1000'])
    expect(days(metric(v, 'costEstimate'))).toEqual(['2026-11-08 3', '2026-11-14 1', '2026-11-15 2'])
    expect(days(metric(v, 'waitedOnYou'))).toEqual([`2026-11-08 ${String(4 * HOUR)}`, `2026-11-15 ${String(HOUR)}`])
  })

  it('keeps the days between two periods that do not touch, and takes them in either order', () => {
    const between = [...runs, entry('2026-11-03T10:00:00Z'), entry('2026-11-10T10:00:00Z')]
    const v = view(between, { periodA: B, periodB: range('2026-11-01', '2026-11-08') })
    expect(v.sparkWindow).toEqual(range('2026-11-01', '2026-11-22'))
    expect(v.periodBRuns).toHaveLength(2)
    expect(metric(v, 'runs').dailySparkline.find((p) => p.date === day('2026-11-10'))?.value).toBe(1)
  })

  it('counts waits on you as worse when they grow, and neutral when they hold', () => {
    const wait = (at: string, h: number): ScanIndexEntry => entry(at, { waitCount: 1, totalWaitDuration: duration(h * HOUR) })
    const more = view([wait('2026-11-09T10:00:00Z', 1), wait('2026-11-16T10:00:00Z', 2)])
    expect(metric(more, 'waitedOnYou')).toMatchObject({ deltaPercent: 100, polarity: 'bad' })
    const same = view([wait('2026-11-09T10:00:00Z', 1), wait('2026-11-16T10:00:00Z', 1)])
    expect(metric(same, 'waitedOnYou')).toMatchObject({ deltaPercent: 0, polarity: 'neutral' })
  })
})

describe('getCompareView: no change from a zero or unmeasured baseline', () => {
  it('gives no change from an empty baseline', () => {
    const v = view([entry('2026-11-16T10:00:00Z', { waitCount: 1, totalWaitDuration: duration(HOUR) })])
    expect(v.summaryA).toMatchObject({ runCount: 0, tokensTotal: 0, activeDuration: 0 })
    expect(v.summaryA.costEstimate.kind).toBe('unmeasured')
    expect(deltas(v)).toEqual([null, null, null, null, null])
    expect(metric(v, 'waitedOnYou').polarity).toBe('neutral')
  })

  it('gives no change from a zero figure, and keeps the others', () => {
    const v = view([entry('2026-11-09T10:00:00Z', { costEstimate: priced(0) }), entry('2026-11-16T10:00:00Z', { waitCount: 1, totalWaitDuration: duration(HOUR) })])
    expect(deltas(v)).toEqual([0, 0, 0, null, null])
    expect(metric(v, 'waitedOnYou').polarity).toBe('neutral')
  })

  it.each([
    ['baseline', '2026-11-09T11:00:00Z'],
    ['window under study', '2026-11-16T11:00:00Z'],
  ])('gives no token or dollar change when a run in the %s has no usage', (_side, at) => {
    const v = view([entry('2026-11-09T10:00:00Z'), entry('2026-11-16T10:00:00Z'), unmeasured(at)])
    expect(metric(v, 'tokens').deltaPercent).toBeNull()
    expect(metric(v, 'costEstimate').deltaPercent).toBeNull()
    expect(metric(v, 'runs').deltaPercent).not.toBeNull()
    expect(metric(v, 'active').deltaPercent).not.toBeNull()
    const gap = day(at.slice(0, 10))
    for (const key of ['tokens', 'costEstimate'] as const) expect(metric(v, key).dailySparkline.find((p) => p.date === gap)?.value).toBeNull()
    expect(metric(v, 'runs').dailySparkline.find((p) => p.date === gap)?.value).toBe(2)
  })

  it('gives no dollar change when a model has no rate, and keeps the token change', () => {
    const v = view([entry('2026-11-09T10:00:00Z'), entry('2026-11-16T10:00:00Z'), entry('2026-11-16T11:00:00Z', { costEstimate: NO_RATE })])
    expect(v.summaryB.costEstimate).toMatchObject({ kind: 'unpriced', partialDollars: 1, pricedRunCount: 1, totalRunCount: 2 })
    expect(metric(v, 'costEstimate').deltaPercent).toBeNull()
    expect(metric(v, 'tokens').deltaPercent).toBe(100)
    expect(metric(v, 'costEstimate').dailySparkline.find((p) => p.date === day('2026-11-16'))?.value).toBeNull()
  })
})

describe('getCompareView: the baseline prefill and clock changes', () => {
  const zone = 'America/New_York'
  // New York leaves daylight time on Sunday, Nov 1, 2026: that local day lasts 25 hours.
  const ny = (utc: string): number => Date.parse(utc)
  const week: DateRangeValue = { start: instant(ny('2026-10-26T04:00:00Z')), end: instant(ny('2026-11-02T05:00:00Z')) }
  const weekBefore: DateRangeValue = { start: instant(ny('2026-10-19T04:00:00Z')), end: week.start }
  const weekAfter: DateRangeValue = { start: week.end, end: instant(ny('2026-11-09T05:00:00Z')) }

  it('prefills the window of the same number of local days just before', () => {
    expect(baselineBefore(B, 'UTC')).toEqual(A)
    expect(baselineBefore(week, zone)).toEqual(weekBefore)
    expect(week.end - week.start).toBe(7 * DAY + HOUR)
    expect(baselineBefore(weekAfter, zone)).toEqual(week)
  })

  it('prefills a window that is not whole days by its length', () => {
    const span: DateRangeValue = { start: instant(day('2026-11-20') + 5 * HOUR), end: instant(day('2026-11-21') + 5 * HOUR) }
    expect(baselineBefore(span, 'UTC')).toEqual({ start: instant(day('2026-11-19') + 5 * HOUR), end: span.start })
  })

  it('uses the prefill when the request leaves the baseline null, and says which it used', () => {
    const v = view([entry('2026-11-09T10:00:00Z'), entry('2026-11-16T10:00:00Z')], { periodA: null })
    expect(v.periodA).toEqual(A)
    expect(metric(v, 'runs').deltaPercent).toBe(0)
  })

  it('puts runs around a 25-hour day in the right period and on their own local day', () => {
    const runs = [
      entry('2026-11-02T04:30:00Z'), // 23:30 on Nov 1 local: the baseline's last day
      entry('2026-11-02T05:00:00Z'), // 00:00 on Nov 2 local: the window under study
    ]
    const v = view(runs, { timeZone: zone, periodA: week, periodB: weekAfter })
    expect([v.summaryA.runCount, v.summaryB.runCount]).toEqual([1, 1])
    const spark = metric(v, 'runs').dailySparkline
    expect(spark).toHaveLength(14)
    expect(spark.filter((p) => p.value !== 0).map((p) => p.date)).toEqual([ny('2026-11-01T04:00:00Z'), week.end])
  })
})

describe('getCompareView: scope, filters and mixes', () => {
  const runs = [
    entry('2026-11-09T10:00:00Z', { toolCounts: tools({ Read: 3, Agent: 1 }) }),
    entry('2026-11-09T11:00:00Z', { projectId: BILLING, projectName: 'billing-api', sourceLabel: 'ci-vm-02', primaryModel: 'gpt-6-luna', toolCounts: tools({ Command: 4 }), toolsUsed: ['Bash'] }),
    entry('2026-11-16T10:00:00Z', { primaryModel: 'claude-sonnet-5', toolCounts: tools({ Edit: 1, Other: 1, Agent: 2 }) }),
    entry('2026-11-17T10:00:00Z', { primaryModel: 'claude-sonnet-5', toolCounts: tools() }),
    entry('2026-11-18T10:00:00Z', { sourceLabel: 'ci-vm-02', toolCounts: tools() }),
  ]

  it('takes one project, or all', () => {
    const one = view(runs, { scope: BILLING })
    expect(one.scopeProject).toEqual(PROJECTS[1])
    expect(one.projects).toEqual([PROJECTS[1]])
    expect([one.summaryA.runCount, one.summaryB.runCount]).toEqual([1, 0])
    const all = view(runs)
    expect(all.scopeProject).toBeNull()
    // The projects with a run in either period, most runs first.
    expect(all.projects.map((p) => p.id)).toEqual([WEB, BILLING])
    expect([all.summaryA.runCount, all.summaryB.runCount]).toEqual([2, 3])
  })

  it('narrows every figure to the unhidden labels and the filters, and keeps the scoped project', () => {
    const hidden = view(runs, { hiddenSourceLabels: ['ci-vm-02'] })
    expect([hidden.summaryA.runCount, hidden.summaryB.runCount, hidden.periodARuns.length, hidden.periodBRuns.length]).toEqual([1, 2, 1, 2])
    expect(hidden.projects.map((p) => p.id)).toEqual([WEB])
    expect(metric(hidden, 'runs').deltaPercent).toBe(100)
    expect(days(metric(hidden, 'runs'))).toHaveLength(3)
    expect(hidden.modelMixA.map((m) => m.family)).toEqual(['claude-opus-5'])

    const filtered = view(runs, { scope: BILLING, filters: [{ kind: 'tool', value: 'Read' }] })
    expect(filtered.scopeProject).toEqual(PROJECTS[1])
    expect(filtered.projects).toEqual([PROJECTS[1]])
    expect(filtered.summaryA.runCount).toBe(0)
    expect(filtered.toolMixA).toEqual([])
  })

  it('shares each period by model family', () => {
    const v = view(runs)
    expect(v.modelMixA).toEqual([
      { family: 'claude-opus-5', models: ['claude-opus-5'], runCount: 1, sharePercent: 50 },
      { family: 'gpt-6-luna', models: ['gpt-6-luna'], runCount: 1, sharePercent: 50 },
    ])
    expect(v.modelMixB.map((m) => [m.family, m.runCount, m.sharePercent])).toEqual([
      ['claude-sonnet-5', 2, 66.7],
      ['claude-opus-5', 1, 33.3],
    ])
  })

  it('shares each period by tool steps in a fixed order, agent calls under Other', () => {
    const v = view(runs)
    expect(v.toolMixA).toEqual([
      { category: 'Read', count: 3, sharePercent: 37.5 },
      { category: 'Command', count: 4, sharePercent: 50 },
      { category: 'Other', count: 1, sharePercent: 12.5 },
    ])
    expect(v.toolMixB).toEqual([
      { category: 'Edit', count: 1, sharePercent: 25 },
      { category: 'Other', count: 3, sharePercent: 75 },
    ])
  })

  it('sends rows without a log path, and no plan figure', () => {
    const v = view(runs)
    expect(Object.keys(v.periodARuns[0] ?? {}).sort()).toEqual(
      ['costEstimate', 'primaryModel', 'projectId', 'projectName', 'runId', 'sourceLabel', 'startedAt', 'subAgentCount', 'title', 'tokensTotal', 'wallDuration'],
    )
    const text = JSON.stringify(v)
    for (const word of ['.jsonl', 'rootFilePath', 'byteOffset', 'planWindow']) expect(text).not.toContain(word)
  })
})

describe('getCompareView: refusals', () => {
  const check = (more: Record<string, unknown>) => checkCompareViewRequest({ ...request(), ...more })

  it('refuses a period that does not end after it starts, or is longer than 366 days', () => {
    expect(check({ periodA: { start: 5, end: 5 } })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'periodA' } })
    expect(check({ periodB: { start: 6, end: 5 } })).toMatchObject({ ok: false, error: { field: 'periodB' } })
    expect(check({ periodB: null })).toMatchObject({ ok: false, error: { field: 'periodB' } })
    expect(check({ periodB: range('2025-01-01', '2026-01-03') })).toMatchObject({ ok: false, error: { field: 'periodB' } })
    expect(check({ periodB: range('2025-01-01', '2026-01-02') })).toMatchObject({ ok: true })
  })

  it('refuses periods more than ten years apart, which would draw a point for every day between', () => {
    expect(check({ periodA: range('2010-01-01', '2010-01-08') })).toMatchObject({ ok: false, error: { field: 'periodA' } })
  })

  it('refuses malformed scope fields', () => {
    expect(check({ scope: '' })).toMatchObject({ ok: false, error: { field: 'scope' } })
    expect(check({ scope: 7 })).toMatchObject({ ok: false, error: { field: 'scope' } })
    expect(check({ timeZone: 'Mars/Olympus_Mons' })).toMatchObject({ ok: false, error: { field: 'timeZone' } })
    expect(check({ hiddenSourceLabels: 'all' })).toMatchObject({ ok: false, error: { field: 'hiddenSourceLabels' } })
    expect(check({ periodA: null })).toMatchObject({ ok: true, value: { periodA: null } })
  })

  it('answers not-found for a project the index does not hold', () => {
    const reply = compareViewOf(request({ scope: projectId('/home/dev/projects/nowhere') }), { entries: [], projects: PROJECTS })
    expect(reply).toEqual({ ok: false, error: { kind: 'not-found', what: 'project', id: '/home/dev/projects/nowhere' } })
  })
})

describe('getCompareView: budget on 10,000 runs', () => {
  // A made-up team's year: 10,000 runs, weighted to a few of 40 projects.
  const projects = Array.from({ length: 40 }, (_, i) => project(projectId(`/home/dev/projects/proj-${String(i)}`), `proj-${String(i)}`))
  const year = day('2025-12-01')
  const entries = Array.from({ length: 10_000 }, (_, i) => {
    const p = projects[(i * i) % 40]
    return entry(year + Math.floor((i / 10_000) * 365 * DAY), {
      projectId: p?.id ?? WEB,
      projectName: p?.name ?? 'proj-0',
      toolCounts: tools({ Read: 5, Command: 3, Edit: 2 }),
      costEstimate: i % 50 === 0 ? NO_RATE : priced(0.5),
    })
  })
  const compare = (more: Partial<CompareViewRequest>) => {
    const reply = compareViewOf(request({ periodA: null, timeZone: 'America/New_York', ...more }), { entries, projects })
    if (!reply.ok) throw new Error(JSON.stringify(reply.error))
    return reply.value
  }
  const calibration = (): number => {
    let checksum = 0
    // Give the calibration enough work to keep short scheduling interruptions from dominating it.
    for (let pass = 0; pass < 60; pass += 1) {
      for (const item of entries) checksum = Math.imul(checksum ^ item.startedAt, 16_777_619)
    }
    if (checksum === 0) throw new Error('calibration checksum is unexpectedly empty')
    return checksum
  }
  interface TimingSample {
    compareMs: number
    ratio: number
  }
  const median = (values: number[]): number =>
    values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? Infinity
  const summarizeTimings = (samples: TimingSample[]): TimingSample => ({
    compareMs: median(samples.map((sample) => sample.compareMs)),
    ratio: median(samples.map((sample) => sample.ratio)),
  })

  const pairedMedian = (run: () => void): TimingSample => {
    run()
    calibration()
    const samples = Array.from({ length: 9 }, (_, i) => {
      let compareMs: number
      let calibrationMs: number
      if (i % 2 === 0) {
        let t0 = performance.now()
        run()
        compareMs = performance.now() - t0
        t0 = performance.now()
        calibration()
        calibrationMs = performance.now() - t0
      } else {
        let t0 = performance.now()
        calibration()
        calibrationMs = performance.now() - t0
        t0 = performance.now()
        run()
        compareMs = performance.now() - t0
      }
      return { compareMs, ratio: compareMs / calibrationMs }
    })
    return summarizeTimings(samples)
  }
  const withinTimeBudget = (result: TimingSample): boolean => result.compareMs < 500 && result.ratio < 20

  it.each([
    ['two weeks of all projects', {}],
    ['two years of all projects', { periodB: range('2025-12-01', '2026-12-01') }],
    ['two weeks of one project', { scope: projects[0]?.id ?? WEB }],
  ] as const)('answers %s within a calibrated time budget', (_what, more) => {
    const result = pairedMedian(() => compare({ periodB: range('2026-11-15', '2026-11-22'), ...more }))
    expect(withinTimeBudget(result), JSON.stringify(result)).toBe(true)
  })

  it('rejects a median compare time over the ceiling even when the median ratio passes', () => {
    const samples = [
      ...Array.from({ length: 4 }, () => ({ compareMs: 550, ratio: 550 / 55 })),
      ...Array.from({ length: 4 }, () => ({ compareMs: 50, ratio: 50 / 4 })),
      { compareMs: 550, ratio: 550 / 5 },
    ]
    const result = summarizeTimings(samples)
    expect(result).toEqual({ compareMs: 550, ratio: 12.5 })
    expect(withinTimeBudget(result)).toBe(false)
  })

  it('answers two 250-run weeks in under 300 KB', () => {
    // A busy fortnight for one team: 500 runs across the two periods.
    const busy = Array.from({ length: 500 }, (_, i) => entry(day('2026-11-08') + i * 40 * 60_000))
    const v = view(busy)
    expect(v.periodARuns.length + v.periodBRuns.length).toBe(500)
    expect(JSON.stringify(v).length).toBeLessThan(300_000)
  })
})
