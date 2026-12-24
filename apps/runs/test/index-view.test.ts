import { absPath, dollars, duration, instant, PRICES_VERSION, projectId, runId, sourceId } from 'agent-logs'
import type { CostEstimate, Project, ScanIndexEntry, Source } from 'agent-logs'
import { describe, expect, it } from 'vitest'

import type { IndexFilter, IndexView, IndexViewRequest } from '../src/reader/api'
import { checkIndexViewRequest, indexViewOf, localDays } from '../src/reader/index-view'

const HOUR = 3_600_000
const DAY = 24 * HOUR

const PRICED: CostEstimate = { kind: 'priced', dollars: dollars(0.42), priceTableVersion: PRICES_VERSION }
const UNPRICED: CostEstimate = {
  kind: 'unpriced',
  priceTableVersion: PRICES_VERSION,
  unpricedModels: ['made-up-model'],
  why: 'no published rate for made-up-model',
  partialDollars: dollars(0),
  pricedRunCount: 0,
  totalRunCount: 1,
}

let next = 0
function entry(at: string, more: Partial<ScanIndexEntry> = {}): ScanIndexEntry {
  next += 1
  const start = instant(Date.parse(at))
  return {
    runId: runId(`run-${String(next)}`),
    sourceId: sourceId('src-a'),
    sourceLabel: 'dana-mbp',
    projectId: projectId('/home/dev/projects/web-app'),
    projectName: 'web-app',
    runner: 'claude_code',
    rootFilePath: absPath(`/home/dev/.claude/projects/run-${String(next)}.jsonl`),
    fileFingerprints: [],
    title: 'A run',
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
    toolCounts: { Read: 1, Command: 0, Edit: 0, Web: 0, Agent: 0, Other: 0 },
    tokens: { kind: 'unmeasured', why: 'test' },
    tokensByModel: [],
    tokensBySession: [[]],
    tokensTotal: 1000,
    costEstimate: PRICED,
    filesTouched: [],
    toolsUsed: ['Read'],
    ...more,
  }
}

const project = (path: string, name: string): Project => ({
  id: projectId(path),
  name,
  repoRoot: null,
  worktreePaths: [],
  galaxyCenter: { x: 0, y: 0 },
  galaxyRadius: 10,
})

const source = (id: string, label: string, status: Source['status'] = 'ok'): Source => ({
  id: sourceId(id),
  label,
  runner: 'claude_code',
  rootPath: absPath(`/home/dev/${id}`),
  fileCount: 0,
  totalBytes: 0,
  minStartedAt: null,
  maxEndedAt: null,
  lastScannedAt: null,
  malformedLineCount: 0,
  unreadableFileCount: 0,
  unknownEventCount: 0,
  hasRecoveredHistory: false,
  status,
  hasPlanWindow: false,
})

const PROJECTS = [project('/home/dev/projects/web-app', 'web-app'), project('/home/dev/projects/billing-api', 'billing-api')]
const SOURCES = [source('src-a', 'dana-mbp'), source('src-b', 'ci-vm-02', 'warning'), source('src-c', 'ci-vm-02')]

function request(more: Partial<IndexViewRequest> = {}): IndexViewRequest {
  return {
    range: '30d',
    brush: null,
    asOf: instant(Date.parse('2026-11-21T12:00:00Z')),
    timeZone: 'UTC',
    hiddenSourceLabels: [],
    filters: [],
    ...more,
  }
}

function view(entries: readonly ScanIndexEntry[], more: Partial<IndexViewRequest> = {}): IndexView {
  const reply = indexViewOf(request(more), { entries, projects: PROJECTS, sources: SOURCES })
  if (!reply.ok) throw new Error(JSON.stringify(reply.error))
  return reply.value
}

const allRuns = (v: IndexView) => v.projectGalaxies.flatMap((g) => g.runs)
const visibleCount = (v: IndexView): number => v.projectGalaxies.reduce((n, g) => n + g.visibleRuns, 0)
const totalCount = (v: IndexView): number => v.projectGalaxies.reduce((n, g) => n + g.totalRuns, 0)

/** The local wall clock at `t` in `timeZone`, as `YYYY-MM-DD HH:MM`. */
function wall(t: number, timeZone: string): string {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  return f.format(new Date(t)).replace(',', '')
}

describe('getIndexView: ranges and local days', () => {
  it('resolves 30d to Oct 23 to Nov 21 for asOf on Nov 21, half-open', () => {
    const v = view([])
    expect(new Date(v.window.start).toISOString()).toBe('2026-10-23T00:00:00.000Z')
    expect(new Date(v.window.end).toISOString()).toBe('2026-11-22T00:00:00.000Z')
    expect(v.dailyStrip).toHaveLength(30)
  })

  it('resolves 7d, 24h and all', () => {
    expect(view([], { range: '7d' }).dailyStrip).toHaveLength(7)
    const day = view([], { range: '24h' })
    expect(day.window.end - day.window.start).toBe(DAY + 1)
    expect(day.dailyStrip).toHaveLength(2)
    const all = view([entry('2026-01-15T10:00:00Z')], { range: 'all' })
    expect(new Date(all.window.start).toISOString()).toBe('2026-01-15T00:00:00.000Z')
    expect(all.dailyStrip.at(-1)?.date).toBe(Date.parse('2026-11-21T00:00:00Z'))
  })

  it('starts each strip day at local midnight across a daylight-saving change', () => {
    // New York leaves daylight time on Sunday, Nov 1, 2026: that local day lasts 25 hours.
    const tz = 'America/New_York'
    const days = localDays(tz, Date.parse('2026-10-30T12:00:00Z'), Date.parse('2026-11-03T12:00:00Z'))
    expect(days.map((d) => wall(d, tz))).toEqual(['2026-10-30 00:00', '2026-10-31 00:00', '2026-11-01 00:00', '2026-11-02 00:00', '2026-11-03 00:00'])
    expect(days.slice(1).map((d, i) => (d - (days[i] ?? 0)) / HOUR)).toEqual([24, 24, 25, 24])

    // 23:30 local on Nov 1 is 04:30 UTC on Nov 2: it counts on Nov 1.
    const late = entry('2026-11-02T04:30:00Z')
    const v = view([late], { range: '7d', timeZone: tz, asOf: instant(Date.parse('2026-11-03T17:00:00Z')) })
    const counted = v.dailyStrip.filter((d) => d.totalRuns > 0).map((d) => wall(d.date, tz))
    expect(counted).toEqual(['2026-11-01 00:00'])
  })

  it('includes a run after Santiago skips midnight at the start of a seven day range', () => {
    const asOf = Date.parse('2026-09-12T16:00:00Z')
    const atTransition = entry('2026-09-06T04:30:00Z')
    const v = view([atTransition], { range: '7d', timeZone: 'America/Santiago', asOf: instant(asOf) })
    expect(totalCount(v)).toBe(1)
    expect(visibleCount(v)).toBe(1)
  })

  it('keeps a late run visible in a brush spanning the Sydney fallback day', () => {
    // Sydney's 2026 fallback day runs from 13:00Z Apr 4 to 14:00Z Apr 5.
    const tz = 'Australia/Sydney'
    const late = entry('2026-04-05T13:30:00Z') // 23:30 local on the 25-hour fallback day
    const start = Date.parse('2026-04-04T13:00:00Z')
    const end = Date.parse('2026-04-05T14:00:00Z')
    const retained = view([late], {
      range: 'all',
      timeZone: tz,
      asOf: instant(Date.parse('2026-04-05T12:00:00Z')),
      brush: { start: instant(start), end: instant(end) },
    })
    expect(visibleCount(retained)).toBe(1)

    const dropped = view([late], {
      range: 'all',
      timeZone: tz,
      asOf: instant(Date.parse('2026-04-05T12:00:00Z')),
      brush: { start: instant(start), end: instant(late.startedAt) },
    })
    expect(visibleCount(dropped)).toBe(0)
  })

  it('steps over a date a zone skipped, and ends', () => {
    // Samoa skipped Friday, 30 Dec 2011, crossing the date line.
    const tz = 'Pacific/Apia'
    const days = localDays(tz, Date.parse('2011-12-28T12:00:00Z'), Date.parse('2012-01-01T12:00:00Z'))
    // 12:00 UTC on 28 Dec is 02:00 local (UTC-10); 12:00 UTC on 1 Jan is 02:00 on 2 Jan (UTC+14).
    expect(days.map((d) => wall(d, tz))).toEqual(['2011-12-28 00:00', '2011-12-29 00:00', '2011-12-31 00:00', '2012-01-01 00:00', '2012-01-02 00:00'])
    const v = view([entry('2011-12-29T20:00:00Z')], { range: '7d', timeZone: tz, asOf: instant(Date.parse('2012-01-01T12:00:00Z')) })
    // Seven dates back from 1 Jan, one of which never happened.
    expect(v.dailyStrip).toHaveLength(6)
    expect(new Set(v.dailyStrip.map((x) => wall(x.date, tz).slice(0, 10))).has('2011-12-30')).toBe(false)
  })

  // Each case was checked in Node's Intl (ICU 78.3, tz 2026e). A clock change at midnight can
  // skip it (the day starts later) or bring it twice (the day starts at the first).
  it.each([
    // zone, date, its start as local wall time and as UTC, hours in the day before and the day itself
    ['America/Santiago', '2026-09-06', '2026-09-06 01:00', '2026-09-06T04:00:00Z', [24, 23]], // 00:00 -> 01:00
    ['America/Santiago', '2026-04-05', '2026-04-05 00:00', '2026-04-05T04:00:00Z', [25, 24]], // 24:00 -> 23:00 the day before
    ['Asia/Beirut', '2026-03-29', '2026-03-29 01:00', '2026-03-28T22:00:00Z', [24, 23]], // 00:00 -> 01:00
    ['Asia/Beirut', '2026-10-25', '2026-10-25 00:00', '2026-10-24T22:00:00Z', [25, 24]], // 24:00 -> 23:00 the day before
    ['America/Havana', '2026-11-01', '2026-11-01 00:00', '2026-11-01T04:00:00Z', [24, 25]], // 01:00 -> 00:00: midnight twice
    ['Asia/Amman', '1995-09-15', '1995-09-15 00:00', '1995-09-14T21:00:00Z', [24, 25]], // midnight twice, east of UTC
    ['America/Argentina/Salta', '1991-10-20', '1991-10-20 02:00', '1991-10-20T04:00:00Z', [24, 22]], // 00:00 -> 02:00
    ['America/Montevideo', '1974-01-13', '1974-01-13 01:30', '1974-01-13T03:00:00Z', [24, 22.5]], // 00:00 -> 01:30
    ['America/Danmarkshavn', '1996-01-01', '1996-01-01 03:00', '1996-01-01T03:00:00Z', [24, 21]], // 00:00 -> 03:00
  ] as const)('starts %s %s at the real start of that day', (tz, date, local, utc, hours) => {
    const at = Date.parse(utc)
    const days = localDays(tz, at - 2 * DAY, at + 2 * DAY)
    const i = days.indexOf(at)
    expect(i, `${date} in ${days.map((d) => wall(d, tz)).join(', ')}`).toBeGreaterThan(0)
    expect(wall(at, tz)).toBe(local)
    // One second earlier is still the day before: no earlier instant has this date.
    expect(wall(at - 1000, tz).slice(0, 10) < date).toBe(true)
    const len = (k: number): number => ((days[k + 1] ?? NaN) - (days[k] ?? NaN)) / HOUR
    expect([len(i - 1), len(i)]).toEqual(hours)
    // Every date in the span appears once, in order.
    const dates = days.map((d) => wall(d, tz).slice(0, 10))
    expect(new Set(dates).size).toBe(dates.length)
    expect([...dates].sort()).toEqual(dates)
  })

  it('puts a run in the hour that midnight repeats on the first of its two days', () => {
    // Havana, 1 Nov 2026: 00:30 comes at 04:30 UTC (daylight time) and again at 05:30 (standard).
    const tz = 'America/Havana'
    const v = view([entry('2026-11-01T04:30:00Z'), entry('2026-11-01T05:30:00Z'), entry('2026-11-01T03:59:00Z')], {
      range: '7d',
      timeZone: tz,
      asOf: instant(Date.parse('2026-11-03T17:00:00Z')),
    })
    const counted = v.dailyStrip.filter((d) => d.totalRuns > 0).map((d) => `${wall(d.date, tz)} ${String(d.totalRuns)}`)
    expect(counted).toEqual(['2026-10-31 00:00 1', '2026-11-01 00:00 2'])
  })

  it('puts a run at 23:59 local on its own day, and one at 00:00 on the next', () => {
    const tz = 'Europe/Berlin'
    const v = view([entry('2026-11-20T22:59:00Z'), entry('2026-11-20T23:00:00Z')], { timeZone: tz })
    const counted = v.dailyStrip.filter((d) => d.totalRuns > 0).map((d) => `${wall(d.date, tz)} ${String(d.totalRuns)}`)
    expect(counted).toEqual(['2026-11-20 00:00 1', '2026-11-21 00:00 1'])
  })
})

describe('getIndexView: visibility and totals', () => {
  const runs = [
    entry('2026-11-10T10:00:00Z'),
    entry('2026-11-11T10:00:00Z', { sourceId: sourceId('src-b'), sourceLabel: 'ci-vm-02', primaryModel: 'gpt-6-luna', costEstimate: UNPRICED }),
    entry('2026-11-12T10:00:00Z', { projectId: projectId('/home/dev/projects/billing-api'), projectName: 'billing-api', toolsUsed: ['Bash'], filesTouched: [absPath('/home/dev/projects/billing-api/README.md')] }),
    entry('2026-11-13T10:00:00Z', { sourceId: sourceId('src-c'), sourceLabel: 'ci-vm-02' }),
    entry('2026-09-01T10:00:00Z'), // outside 30d: never shipped
  ]

  it('ships every run in range, newest first per galaxy, as rows without the heavy lists', () => {
    const v = view(runs)
    expect(totalCount(v)).toBe(4)
    expect(visibleCount(v)).toBe(4)
    const web = v.projectGalaxies.find((g) => g.project.name === 'web-app')
    expect(web?.runs.map((r) => new Date(r.row.startedAt).toISOString().slice(0, 10))).toEqual(['2026-11-13', '2026-11-11', '2026-11-10'])
    for (const key of ['fileFingerprints', 'filesTouched', 'toolsUsed', 'tokens', 'models', 'tokensBySession']) expect(Object.keys(web?.runs[0]?.row ?? {})).not.toContain(key)
  })

  it('a hidden label marks its runs not visible and drops the totals by exactly its runs', () => {
    const shown = view(runs)
    const hidden = view(runs, { hiddenSourceLabels: ['ci-vm-02'] })
    expect(totalCount(hidden)).toBe(totalCount(shown))
    expect(visibleCount(hidden)).toBe(visibleCount(shown) - 2)
    expect(hidden.visibleTokens).toBe(shown.visibleTokens - 2000)
    expect(allRuns(hidden).filter((r) => !r.visible).every((r) => r.row.sourceLabel === 'ci-vm-02')).toBe(true)
    expect(hidden.dailyStrip.reduce((n, d) => n + d.visibleRuns, 0)).toBe(2)
    const group = hidden.sourceGroups.find((g) => g.label === 'ci-vm-02')
    expect(group).toMatchObject({ enabled: false, runCount: 2, status: 'warning' })
    expect(group?.sourceIds).toEqual(['src-b', 'src-c'])
  })

  it('sums priced and unpriced runs to $X+ (N unpriced)', () => {
    const v = view(runs)
    expect(v.visibleCostEstimate).toMatchObject({ kind: 'unpriced', pricedRunCount: 3, totalRunCount: 4 })
    expect(v.visibleCostEstimate.kind === 'unpriced' ? Number(v.visibleCostEstimate.partialDollars) : 0).toBeCloseTo(1.26)
  })

  it('counts an unmeasured run as unpriced, and a run that is a partial sum of its sessions as one run', () => {
    const unmeasured: CostEstimate = { kind: 'unmeasured', priceTableVersion: PRICES_VERSION, why: 'no token usage to price' }
    // A run of four sessions, one priced: within the run N is 3 sessions.
    const sessions: CostEstimate = { kind: 'unpriced', priceTableVersion: PRICES_VERSION, unpricedModels: [], why: 'no token usage to price', partialDollars: dollars(1), pricedRunCount: 1, totalRunCount: 4 }
    const mixed = [
      entry('2026-11-12T10:00:00Z', { costEstimate: PRICED }),
      entry('2026-11-12T11:00:00Z', { costEstimate: unmeasured, tokensTotal: 0 }),
      entry('2026-11-12T12:00:00Z', { costEstimate: sessions }),
    ]
    const v = view(mixed)
    expect(v.visibleCostEstimate).toMatchObject({ kind: 'unpriced', pricedRunCount: 1, totalRunCount: 3 })
    expect(v.visibleCostEstimate.kind === 'unpriced' ? Number(v.visibleCostEstimate.partialDollars) : 0).toBeCloseTo(1.42)
    // Every run unmeasured: the rail still reads est. —.
    expect(view([entry('2026-11-12T10:00:00Z', { costEstimate: unmeasured })]).visibleCostEstimate.kind).toBe('unmeasured')
  })

  it.each<[IndexFilter, number]>([
    [{ kind: 'project', value: '/home/dev/projects/billing-api' }, 1],
    [{ kind: 'model', value: 'gpt-6-luna' }, 1],
    [{ kind: 'source', value: 'ci-vm-02' }, 2],
    [{ kind: 'tool', value: 'Bash' }, 1],
    [{ kind: 'file', value: '/home/dev/projects/billing-api/README.md' }, 1],
  ])('the %o filter narrows to %i run(s) and fades the rest in place', (filter, expected) => {
    const v = view(runs, { filters: [filter] })
    expect(visibleCount(v)).toBe(expected)
    expect(totalCount(v)).toBe(4)
    expect(v.modelBuckets.reduce((n, b) => n + b.runCount, 0)).toBe(expected)
  })

  it('a brush fades runs outside it on the galaxy but not on the strip', () => {
    const v = view(runs, { brush: { start: instant(Date.parse('2026-11-11T00:00:00Z')), end: instant(Date.parse('2026-11-13T00:00:00Z')) } })
    expect(visibleCount(v)).toBe(2)
    expect(v.dailyStrip.reduce((n, d) => n + d.visibleRuns, 0)).toBe(4)
  })

  it('groups models by family with shares of the visible runs', () => {
    const v = view(runs)
    expect(v.modelBuckets.map((b) => [b.family, b.runCount, b.sharePercent])).toEqual([
      ['claude-opus-5', 3, 75],
      ['gpt-6-luna', 1, 25],
    ])
  })
})

describe('getIndexView: refusals', () => {
  it('refuses a brush outside the range', () => {
    const reply = indexViewOf(request({ brush: { start: instant(Date.parse('2026-09-01T00:00:00Z')), end: instant(Date.parse('2026-11-01T00:00:00Z')) } }), {
      entries: [],
      projects: PROJECTS,
      sources: SOURCES,
    })
    expect(reply).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'brush' } })
  })

  it('refuses an unknown time zone, and other malformed fields', () => {
    expect(checkIndexViewRequest({ ...request(), timeZone: 'Mars/Olympus_Mons' })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'timeZone' } })
    expect(checkIndexViewRequest({ ...request(), range: '90d' })).toMatchObject({ ok: false, error: { field: 'range' } })
    expect(checkIndexViewRequest({ ...request(), filters: [{ kind: 'colour', value: 'x' }] })).toMatchObject({ ok: false, error: { field: 'filters' } })
    expect(checkIndexViewRequest({ ...request(), brush: { start: 5, end: 5 } })).toMatchObject({ ok: false, error: { field: 'brush' } })
    expect(checkIndexViewRequest(request())).toMatchObject({ ok: true })
  })
})
