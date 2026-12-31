import { fileURLToPath } from 'node:url'

import { absPath, duration, instant, projectId, ScanIndex, sourceId } from 'agent-logs'
import { nodeFileAccess } from 'agent-logs/node'
import type { ScanHost, ScanIndexEntry, Source } from 'agent-logs'
import { describe, expect, it } from 'vitest'

import type { ProjectView, ProjectViewRequest } from '../src/reader/api'
import { compareViewOf } from '../src/reader/compare-view'
import { indexViewOf } from '../src/reader/index-view'
import { checkProjectViewRequest, projectViewOf } from '../src/reader/project-view'
import { billing, BILLING, DAY, entry, HOUR, NO_RATE, PROJECTS, priced, tools, UNASSIGNED, unmeasured, WEB } from './project-fixtures'

const AS_OF = instant(Date.parse('2026-11-21T12:00:00Z'))

function request(more: Partial<ProjectViewRequest> = {}): ProjectViewRequest {
  return { projectId: WEB, range: '30d', asOf: AS_OF, timeZone: 'UTC', hiddenSourceLabels: [], filters: [], ...more }
}

function view(entries: readonly ScanIndexEntry[], more: Partial<ProjectViewRequest> = {}): ProjectView {
  const reply = projectViewOf(request(more), { entries, projects: PROJECTS })
  if (!reply.ok) throw new Error(JSON.stringify(reply.error))
  return reply.value
}

it('shows the scanned price of mixed calls in the record, project and Compare', async () => {
  const index = ScanIndex.fromSnapshot(null)
  const files = nodeFileAccess()
  const host: ScanHost = {
    gitCommonDir: () => Promise.resolve(absPath('/home/dev/projects/example-app/.git')),
    agySummaries: () => Promise.resolve([]),
  }
  const sources: Source[] = [{
    id: sourceId('claude-example'), label: 'Example', runner: 'claude_code',
    rootPath: absPath(fileURLToPath(new URL('../../../packages/agent-logs/fixtures/pricing/claude', import.meta.url))),
    fileCount: 0, totalBytes: 0, minStartedAt: null, maxEndedAt: null, lastScannedAt: null,
    malformedLineCount: 0, unreadableFileCount: 0, unknownEventCount: 0,
    hasRecoveredHistory: false, status: 'ok', hasPlanWindow: false,
  }]
  const now = instant(Date.UTC(2026, 11, 28))
  await index.update(files, host, sources, { now, mode: 'full' })
  const [run] = index.entries()
  if (run === undefined) throw new Error('fixture did not scan')
  const { costBreakdown, ...savedBeforeBreakdowns } = run
  const reloaded = ScanIndex.fromSnapshot({ ...index.snapshot(), entries: [savedBeforeBreakdowns] })
  expect(costBreakdown).toBeDefined()
  expect(reloaded.entry(run.runId)?.costBreakdown).toEqual(costBreakdown)
  const inputs = { entries: index.entries(), projects: index.projects() }
  const project = projectViewOf(request({ projectId: run.projectId, asOf: now }), inputs)
  const compare = compareViewOf({
    scope: run.projectId, asOf: now, periodA: null, periodB: { start: instant(now - DAY), end: now },
    timeZone: 'UTC', hiddenSourceLabels: [], filters: [],
  }, inputs)
  const opened = await index.openRun(files, host, run.runId, sources, { now })
  if (opened.kind !== 'open') throw new Error('fixture did not open')

  // Haiku short + Haiku long + Opus fast (including two searches) + Sonnet standard.
  expect(run.costEstimate.kind === 'priced' ? run.costEstimate.dollars : NaN)
    .toBeCloseTo(0.00645 + 0.0322505 + 0.068 + 0.012, 10)
  expect(project.ok && project.value.totals.costEstimate).toEqual(run.costEstimate)
  expect(compare.ok && compare.value.summaryB.costEstimate).toEqual(run.costEstimate)
  expect(opened.record.run.costEstimate).toEqual(run.costEstimate)
  expect(opened.record.run.rootSession.ownCostEstimate).toEqual(run.costEstimate)
  expect(project.ok && project.value.costBreakdown?.byKind).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: 'webSearch', dollars: 0.02, tokens: 0 }),
  ]))
  expect(opened.record.costBreakdown?.byKind.find((part) => part.key === 'webSearch')?.dollars).toBe(0.02)
  const stepPrices = [0.00645, 0.0322505, 0.034, 0.034, 0.012]
  expect(opened.record.steps).toHaveLength(stepPrices.length)
  opened.record.steps.forEach(({ costShare }, i) => {
    expect(costShare.kind === 'priced' ? costShare.dollars : NaN).toBeCloseTo(stepPrices[i] ?? NaN, 10)
  })
})

describe('getProjectView: totals', () => {
  const runs = [
    entry('2026-11-20T10:00:00Z', { wallDuration: duration(2 * HOUR), activeDuration: duration(HOUR), tokensTotal: 3000, costEstimate: priced(3), primaryModel: 'claude-opus-5' }),
    entry('2026-11-19T10:00:00Z', { wallDuration: duration(HOUR), activeDuration: duration(HOUR / 2), tokensTotal: 500, costEstimate: priced(0.5), primaryModel: 'claude-sonnet-5' }),
    entry('2026-10-30T10:00:00Z', { tokensTotal: 100, costEstimate: priced(0.1), primaryModel: 'claude-opus-5' }),
    entry('2026-09-01T10:00:00Z'), // outside 30d
  ]

  it('sums cost parts only for runs in range that pass the current filters', () => {
    const row = (at: string, sourceLabel: string, dollars: number) => entry(at, {
      sourceLabel,
      tokensTotal: 100,
      costEstimate: priced(dollars),
      costBreakdown: {
        byKind: [{ key: 'input', dollars, tokens: 100, unpriced: false }],
        byModel: [{ key: 'claude-opus-5', dollars, tokens: 100, unpriced: false }],
      },
    })
    const runsWithCosts = [
      row('2026-11-21T10:00:00Z', 'Example A', 1),
      row('2026-11-21T09:00:00Z', 'Example B', 2),
      row('2026-10-01T10:00:00Z', 'Example A', 4),
    ]
    const scoped = view(runsWithCosts, { range: '7d', hiddenSourceLabels: ['Example B'] })
    expect(scoped.costBreakdown).toEqual(runsWithCosts[0]?.costBreakdown)
    expect(scoped.totals.costEstimate).toEqual(priced(1))
    expect(scoped.runs.map((run) => run.visible)).toEqual([true, false])
  })

  it('matches the Index for a project that holds every run', () => {
    for (const range of ['24h', '7d', '30d', 'all'] as const) {
      const project = view(runs, { range })
      const index = indexViewOf({ range, brush: null, asOf: AS_OF, timeZone: 'UTC', hiddenSourceLabels: [], filters: [] }, { entries: runs, projects: PROJECTS, sources: [] })
      if (!index.ok) throw new Error('index view failed')
      expect(project.window).toEqual(index.value.window)
      expect(project.totals.costEstimate).toEqual(index.value.visibleCostEstimate)
      expect(project.totals.tokensTotal).toBe(index.value.visibleTokens)
      expect(project.totals.runCount).toBe(index.value.projectGalaxies[0]?.visibleRuns ?? 0)
      expect(project.byModel).toEqual(index.value.modelBuckets)
      expect(project.runs).toEqual(index.value.projectGalaxies[0]?.runs ?? [])
    }
  })

  it('sums wall time, active time and tokens over the runs in range', () => {
    const v = view(runs)
    expect(v.totals).toMatchObject({ runCount: 3, wallDuration: 3 * HOUR + 60_000, activeDuration: HOUR + HOUR / 2 + 30_000, tokensTotal: 3600 })
    expect(v.totals.costEstimate).toEqual(priced(3.6))
  })

  it('lists the runs newest first', () => {
    expect(view(runs).runs.map((r) => r.row.startedAt)).toEqual([Date.parse('2026-11-20T10:00:00Z'), Date.parse('2026-11-19T10:00:00Z'), Date.parse('2026-10-30T10:00:00Z')])
  })

  it('carries a row without the log path lists, and no color or plan figure', () => {
    const text = JSON.stringify(view(runs))
    expect(text).not.toContain('fileFingerprints')
    expect(text).not.toContain('filesTouched')
    expect(text).not.toMatch(/color|plan/i)
  })

  it('shows a mix of priced and unpriced runs as a partial total', () => {
    const v = view([entry('2026-11-20T10:00:00Z'), entry('2026-11-20T11:00:00Z', { costEstimate: NO_RATE })])
    expect(v.totals.costEstimate.kind).toBe('unpriced')
    expect(v.totals.costEstimate).toMatchObject({ partialDollars: 1 })
  })

  it('tags a project of unmeasured runs with a reason, never zero', () => {
    const v = view([unmeasured('2026-11-20T10:00:00Z')])
    expect(v.totals.costEstimate).toMatchObject({ kind: 'unmeasured' })
    expect(v.totals.costEstimate).toHaveProperty('why')
  })
})

describe('getProjectView: model and tool shares', () => {
  it('counts runs by model family, biggest first', () => {
    const v = view([
      entry('2026-11-20T10:00:00Z', { primaryModel: 'claude-opus-5' }),
      entry('2026-11-20T11:00:00Z', { primaryModel: 'claude-opus-5-20261001' }),
      entry('2026-11-20T12:00:00Z', { primaryModel: 'claude-sonnet-5' }),
      entry('2026-11-20T13:00:00Z', { primaryModel: 'claude-opus-5' }),
    ])
    expect(v.byModel.map((m) => [m.family, m.runCount, m.sharePercent])).toEqual([
      ['claude-opus-5', 3, 75],
      ['claude-sonnet-5', 1, 25],
    ])
    expect(v.byModel[0]?.models).toEqual(['claude-opus-5', 'claude-opus-5-20261001'])
  })

  it('sums tool steps and keeps every category with a count, Agent and Other too', () => {
    const v = view([
      entry('2026-11-20T10:00:00Z', { toolCounts: tools({ Read: 4, Edit: 2 }) }),
      entry('2026-11-20T11:00:00Z', { toolCounts: tools({ Read: 2, Agent: 1, Other: 1 }) }),
    ])
    expect(v.byTool).toEqual([
      { category: 'Read', count: 6, sharePercent: 60 },
      { category: 'Edit', count: 2, sharePercent: 20 },
      { category: 'Agent', count: 1, sharePercent: 10 },
      { category: 'Other', count: 1, sharePercent: 10 },
    ])
  })

  it('gives no tool shares when no step used a tool', () => {
    expect(view([entry('2026-11-20T10:00:00Z', { toolCounts: tools() })]).byTool).toEqual([])
  })
})

describe('getProjectView: what is visible', () => {
  const runs = [
    entry('2026-11-20T10:00:00Z', { sourceLabel: 'dana-mbp', tokensTotal: 1000, costEstimate: priced(1), toolCounts: tools({ Read: 3 }) }),
    entry('2026-11-19T10:00:00Z', { sourceLabel: 'dana-mbp', tokensTotal: 1000, costEstimate: priced(1), toolCounts: tools({ Read: 3 }) }),
    entry('2026-11-18T10:00:00Z', { sourceLabel: 'wsl', tokensTotal: 4000, costEstimate: priced(4), primaryModel: 'claude-sonnet-5', toolCounts: tools({ Command: 5 }) }),
  ]

  it('keeps a hidden source’s runs in the list, not visible, and out of every sum', () => {
    const all = view(runs)
    const v = view(runs, { hiddenSourceLabels: ['wsl'] })
    expect(v.runs).toHaveLength(3)
    expect(v.runs.map((r) => r.visible)).toEqual([true, true, false])
    expect(v.totals).toMatchObject({ runCount: 2, tokensTotal: 2000 })
    expect(v.totals.costEstimate).toEqual(priced(2))
    expect(v.byModel.map((m) => m.family)).toEqual(['claude-opus-5'])
    expect(v.byTool.map((t) => t.category)).toEqual(['Read'])
    expect(all.totals).toMatchObject({ runCount: 3, tokensTotal: 6000 })
  })

  it('fades the runs a filter leaves out', () => {
    const v = view(runs, { filters: [{ kind: 'model', value: 'claude-sonnet-5' }] })
    expect(v.runs.map((r) => r.visible)).toEqual([false, false, true])
    expect(v.totals.runCount).toBe(1)
  })

  it('counts only the project’s own runs, even under a filter for another project', () => {
    const v = view([...runs, billing('2026-11-20T10:00:00Z')], { filters: [{ kind: 'project', value: BILLING }] })
    expect(v.runs).toHaveLength(3)
    expect(v.totals.runCount).toBe(0)
  })
})

describe('getProjectView: ranges', () => {
  const runs = [
    entry('2026-11-21T11:00:00Z'), // inside 24h
    entry('2026-11-20T11:00:00Z'), // outside 24h, inside 7d
    entry('2026-11-10T11:00:00Z'), // inside 30d
    entry('2026-10-22T23:59:59Z'), // before 30d
    billing('2026-01-05T09:00:00Z'), // another project, earliest of all
  ]

  it('cuts each range by the run’s start', () => {
    expect(view(runs, { range: '24h' }).totals.runCount).toBe(1)
    expect(view(runs, { range: '7d' }).totals.runCount).toBe(2)
    expect(view(runs, { range: '30d' }).totals.runCount).toBe(3)
    expect(view(runs, { range: 'all' }).totals.runCount).toBe(4)
  })

  it('starts the all range where the Index starts it, at the earliest run of any project', () => {
    expect(view(runs, { range: 'all' }).window.start).toBe(Date.parse('2026-01-05T00:00:00Z'))
    expect(view(runs, { range: '30d' }).window).toEqual({ start: Date.parse('2026-10-23T00:00:00Z'), end: Date.parse('2026-11-22T00:00:00Z') })
  })

  it('answers a known project with no runs in range with zeros and empty lists', () => {
    const v = view(runs, { projectId: BILLING, range: '7d' })
    expect(v.project.id).toBe(BILLING)
    expect(v.totals).toMatchObject({ runCount: 0, wallDuration: 0, activeDuration: 0, tokensTotal: 0 })
    expect(v.totals.costEstimate.kind).toBe('unmeasured')
    expect([v.byModel, v.byTool, v.runs]).toEqual([[], [], []])
  })

  it('opens the unassigned project like any other', () => {
    const v = view([entry('2026-11-20T10:00:00Z', { projectId: UNASSIGNED, projectName: 'unassigned' })], { projectId: UNASSIGNED })
    expect(v.project.name).toBe('unassigned')
    expect(v.totals.runCount).toBe(1)
  })

  it('cuts a 30-day range into 30 local days across a clock change, both ways', () => {
    for (const [asOf, start, end] of [
      ['2026-03-20T12:00:00Z', '2026-02-19T05:00:00Z', '2026-03-21T04:00:00Z'], // spring forward on Mar 8
      ['2026-11-20T12:00:00Z', '2026-10-22T04:00:00Z', '2026-11-21T05:00:00Z'], // fall back on Nov 1
    ] as const) {
      const v = view([entry(asOf)], { asOf: instant(Date.parse(asOf)), timeZone: 'America/New_York' })
      expect(v.window).toEqual({ start: Date.parse(start), end: Date.parse(end) })
      // 30 days of 24 h, less or plus the hour the clock moved.
      expect((Number(v.window.end) - Number(v.window.start)) / DAY).not.toBe(30)
      expect(v.totals.runCount).toBe(1)
    }
  })
})

describe('getProjectView: refusals', () => {
  it('answers an unknown project id with not-found', () => {
    const reply = projectViewOf(request({ projectId: projectId('/home/dev/projects/nowhere') }), { entries: [entry('2026-11-20T10:00:00Z')], projects: PROJECTS })
    expect(reply).toEqual({ ok: false, error: { kind: 'not-found', what: 'project', id: '/home/dev/projects/nowhere' } })
  })

  it('answers an unknown time zone with invalid-request', () => {
    expect(checkProjectViewRequest({ ...request(), timeZone: 'Mars/Olympus' })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'timeZone' } })
  })

  it('checks each field of the request', () => {
    const bad = (more: Record<string, unknown>) => checkProjectViewRequest({ ...request(), ...more })
    expect(bad({ projectId: 7 })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'projectId' } })
    expect(bad({ projectId: '' })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'projectId' } })
    expect(bad({ range: '90d' })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'range' } })
    expect(bad({ asOf: -1 })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'asOf' } })
    expect(bad({ filters: [{ kind: 'nope', value: 'x' }] })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'filters' } })
    expect(checkProjectViewRequest(null)).toMatchObject({ ok: false })
    expect(checkProjectViewRequest(request())).toMatchObject({ ok: true })
  })
})
