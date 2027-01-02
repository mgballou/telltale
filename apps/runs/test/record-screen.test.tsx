// @vitest-environment jsdom
// The record page's frame over a scripted reader client. The real check is
// `node scripts/app-check.mjs record` against the built Windows app; these cover the parts in
// jsdom. Every title, project and label here is fictional.

import { absPath, dollars, duration, instant, projectId, runId, sourceId } from 'agent-logs'
import type { CostEstimate, Project, Run, Session, ToolCategory } from 'agent-logs'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { headerFacts } from '../src/components/RecordHeader'
import type { ApiError, IndexRow, ReaderClient, ReaderEvent, RecordView, Reply, ReplyMeta } from '../src/reader/api'
import { breadcrumbsFor } from '../src/routes'
import { figuresOfRow, figuresOfView, MISSING_TEXT, RecordScreen, stripItems } from '../src/routes/record-screen'
import type { RecordNames } from '../src/routes'
import { dateSpanText, durationText, waitsText } from '../src/lib/time-format'

beforeEach(() => {
  // jsdom has no Canvas 2D context: the river band draws nothing here (test/river.test.tsx draws it).
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('durations and dates', () => {
  it('write two units at most', () => {
    const cases: [number, string][] = [
      [0, '0s'],
      [24_000, '24s'],
      [96_000, '1m 36s'],
      [41 * 60_000, '41m'],
      [72 * 60_000, '1h 12m'],
      [22 * 3_600_000, '22h'],
      [(15 * 24 + 6) * 3_600_000, '15d 6h'],
      [3_599_600, '1h'],
      [59_600, '1m'],
    ]
    for (const [ms, want] of cases) expect(durationText(ms), String(ms)).toBe(want)
    expect(waitsText(2, 96_000)).toBe('2 · 1m 36s')
  })

  it('read — for a duration that is not a number', () => {
    expect(durationText(Number.NaN)).toBe('—')
    expect(durationText(Number.POSITIVE_INFINITY)).toBe('—')
    expect(waitsText(1, Number.NaN)).toBe('1 · —')
  })

  it('write one day as a clock span, and days as a date span', () => {
    const now = Date.UTC(2026, 11, 3, 12)
    expect(dateSpanText(Date.UTC(2026, 10, 20, 21, 39), Date.UTC(2026, 10, 20, 22, 51), 'UTC', now)).toBe('Nov 20 21:39–22:51')
    expect(dateSpanText(Date.UTC(2026, 10, 6, 9), Date.UTC(2026, 10, 21, 15), 'UTC', now)).toBe('Nov 6 → Nov 21')
  })

  it('give the year when a date falls outside this year', () => {
    const now = Date.UTC(2026, 11, 3, 12)
    expect(dateSpanText(Date.UTC(2025, 10, 20, 21, 39), Date.UTC(2025, 10, 20, 22, 51), 'UTC', now)).toBe('Nov 20, 2025 21:39–22:51')
    expect(dateSpanText(Date.UTC(2025, 11, 30, 9), Date.UTC(2026, 0, 2, 15), 'UTC', now)).toBe('Dec 30, 2025 → Jan 2, 2026')
    // This year is the zone's: at 02:00 UTC on 1 Jan it is still the old year in New York.
    expect(dateSpanText(Date.UTC(2026, 10, 20, 15), Date.UTC(2026, 10, 20, 16), 'America/New_York', Date.UTC(2027, 0, 1, 2))).toBe('Nov 20 10:00–11:00')
  })

  it('compare calendar days in the zone, not the month and day alone', () => {
    const now = Date.UTC(2026, 11, 3, 12)
    // The same `Nov 20` a year apart is two days, not one.
    expect(dateSpanText(Date.UTC(2025, 10, 20, 9), Date.UTC(2026, 10, 20, 10), 'UTC', now)).toBe('Nov 20, 2025 → Nov 20, 2026')
    // 23:30 to 00:30 UTC is two days in UTC and one in New York.
    const start = Date.UTC(2026, 10, 20, 23, 30)
    const end = Date.UTC(2026, 10, 21, 0, 30)
    expect(dateSpanText(start, end, 'UTC', now)).toBe('Nov 20 → Nov 21')
    expect(dateSpanText(start, end, 'America/New_York', now)).toBe('Nov 20 18:30–19:30')
  })

  it('read — for a date that is not a number', () => {
    expect(dateSpanText(Number.NaN, Date.UTC(2026, 10, 20), 'UTC')).toBe('—')
    expect(dateSpanText(Date.UTC(2026, 10, 20), Number.NaN, 'UTC')).toBe('—')
  })
})

// ---------------------------------------------------------------------------------------------
// Fixtures: a long run, priced, and its index row.

const V = 'test-prices'
const PRICED: CostEstimate = { kind: 'priced', dollars: dollars(3.2), priceTableVersion: V }
const PARTIAL: CostEstimate = { kind: 'unpriced', priceTableVersion: V, unpricedModels: ['m'], why: 'no rate', partialDollars: dollars(41.2), pricedRunCount: 9, totalRunCount: 12 }
const NONE: CostEstimate = { kind: 'unmeasured', priceTableVersion: V, why: 'no usage' }
const START = Date.UTC(2026, 10, 20, 21, 39)
const ID = runId('claude_code:run-06')
const TOOLS: Record<ToolCategory, number> = { Read: 42, Command: 37, Edit: 61, Web: 22, Agent: 2, Other: 0 }
const TOOL_TOKENS: Record<ToolCategory, number> = { Read: 1_200_000, Command: 900_000, Edit: 1_500_000, Web: 400_000, Agent: 100_000, Other: 0 }

function runOf(over: Partial<Run> = {}): Run {
  return {
    id: ID,
    projectId: projectId('billing-api'),
    sourceId: sourceId('src-1'),
    sourceLabel: 'dana-mbp',
    runner: 'claude_code',
    title: 'Add retry to webhook sender',
    primaryModel: 'claude-opus',
    models: [],
    startedAt: instant(START),
    endedAt: instant(START + 72 * 60_000),
    wallDuration: duration(72 * 60_000),
    activeDuration: duration(41 * 60_000),
    turnCount: 3,
    stepCount: 164,
    subAgentCount: 2,
    waitCount: 2,
    totalWaitDuration: duration(96_000),
    tokens: { kind: 'measured', tokens: {} },
    tokensTotal: 4_100_000,
    costEstimate: PRICED,
    toolCounts: TOOLS,
    filesTouched: [],
    rootSession: { id: 'root-1' } as unknown as Session,
    ...over,
  } as Run
}

function viewOf(run: Run, playbackMode: 'short' | 'long' = 'short'): RecordView {
  return {
    run,
    project: { id: run.projectId, name: 'billing-api' } as Project,
    playbackMode,
    subAgents: [],
    subAgentGroups: [],
    waits: [],
    failures: { byCategory: { Read: 0, Command: 0, Edit: 0, Web: 0, Agent: 0, Other: 0 }, steps: [], withoutResult: 0 },
    limitStops: { stops: [], unknown: null },
    idleGaps: [],
    turns: [],
    statsStrip: {
      costEstimate: run.costEstimate,
      stepCount: run.stepCount,
      toolCounts: run.toolCounts,
      toolTokens: TOOL_TOKENS,
      subAgentCount: run.subAgentCount,
      waitCount: run.waitCount,
      totalWaitDuration: run.totalWaitDuration,
      turnCount: run.turnCount,
      activeDuration: run.activeDuration,
      tokensTotal: run.tokensTotal,
    },
    firstPage: { rows: [], nextCursor: null, totalInWindow: 0 },
  } as unknown as RecordView
}

function rowOf(run: Run): IndexRow {
  return {
    runId: run.id,
    sourceId: run.sourceId,
    sourceLabel: run.sourceLabel,
    projectId: run.projectId,
    projectName: 'billing-api',
    runner: run.runner,
    rootFilePath: absPath('/logs/run-06.jsonl'),
    title: run.title,
    primaryModel: run.primaryModel,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    wallDuration: run.wallDuration,
    activeDuration: run.activeDuration,
    stepCount: run.stepCount,
    subAgentCount: run.subAgentCount,
    turnCount: run.turnCount,
    waitCount: run.waitCount,
    totalWaitDuration: run.totalWaitDuration,
    toolCounts: run.toolCounts,
    tokensByModel: [],
    tokensTotal: run.tokensTotal,
    costEstimate: run.costEstimate,
  }
}

describe('the stats strip', () => {
  it('puts est. $ first, then a short run’s four tool counts, with tokens per tool for the tooltip', () => {
    const items = stripItems(figuresOfView(viewOf(runOf())))
    expect(items.map((i) => i.label)).toEqual(['Est. $', 'Steps', 'Read', 'Command', 'Edit', 'Web', 'Sub-agents', 'Turns', 'Waits'])
    expect(items.map((i) => i.value)).toEqual(['$3.20', '164', '42', '37', '61', '22', '2', '3', '2 · 1m 36s'])
    expect(items.slice(2, 6).map((i) => i.secondary)).toEqual(['1.2M tok', '900K tok', '1.5M tok', '400K tok'])
  })

  it('shows Active and Tokens in place of the tools on a long run, every token in the tooltip', () => {
    const run = runOf({ stepCount: 2210, wallDuration: duration((15 * 24 + 6) * 3_600_000), activeDuration: duration(22 * 3_600_000), tokensTotal: 540_128_903 })
    const items = stripItems(figuresOfView(viewOf(run, 'long')))
    expect(items.map((i) => i.label)).toEqual(['Est. $', 'Steps', 'Active', 'Tokens', 'Sub-agents', 'Turns', 'Waits'])
    expect(items.slice(1, 4).map((i) => i.value)).toEqual(['2,210', '22h', '540.1M'])
    expect(items[3]?.secondary).toBe('540,128,903 tok')
  })

  it('shows — and the reason for a long run with no usage in its log, from the log or from its index row', () => {
    const tokens = { kind: 'unmeasured', why: 'no token usage in log' } as const
    const run = runOf({ stepCount: 2210, wallDuration: duration(26 * 3_600_000), tokens, tokensTotal: 0, costEstimate: NONE })
    for (const figures of [figuresOfView(viewOf(run, 'long')), figuresOfRow({ ...rowOf(run), unmeasuredTokens: tokens })]) {
      expect(stripItems(figures)[3]).toEqual({ label: 'Tokens', value: '—', status: 'unavailable', unavailableReason: tokens.why })
    }
  })

  it('reads est. — with no price, never $0, and $X+ with the unpriced count beside a partial sum', () => {
    const none = stripItems(figuresOfView(viewOf(runOf({ costEstimate: NONE }))))[0]
    expect(none).toMatchObject({ label: 'Est. $', value: 'Est. —', status: 'unmeasured', unavailableReason: 'unmeasured' })
    const partial = stripItems(figuresOfView(viewOf(runOf({ costEstimate: PARTIAL }))))[0]
    expect(partial).toMatchObject({ value: '$41.20+', status: 'unmeasured', unavailableReason: '3 unpriced' })
  })

  it('draws from the index row when the file is gone, with no tokens per tool', () => {
    const f = figuresOfRow(rowOf(runOf()))
    expect(f.toolTokens).toBeNull()
    expect(f.playbackMode).toBe('short')
    const items = stripItems(f)
    expect(items.map((i) => i.value)).toEqual(['$3.20', '164', '42', '37', '61', '22', '2', '3', '2 · 1m 36s'])
    for (const i of items.slice(2, 6)) expect(i).toMatchObject({ unavailableReason: 'tokens per tool need the log file' })
  })
})

describe('the header', () => {
  const NOW = Date.UTC(2026, 11, 3, 12)
  const FACTS = ['claude-opus', 'Claude Code', 'dana-mbp', 'Nov 20 21:39–22:51', 'wall 1h 12m', 'active 41m', '164 steps', '2 sub-agents', '3 turns']

  it('lists every fact in order, with no est. $ in the line', () => {
    const facts = headerFacts({ ...figuresOfView(viewOf(runOf())).header }, 'UTC', NOW)
    expect(facts.map((f) => f.field)).toEqual(['model', 'runner', 'source', 'dates', 'wall', 'active', 'steps', 'sub-agents', 'turns'])
    expect(facts.map((f) => f.text)).toEqual(FACTS)
  })

  it('lists the same facts from the index row when the file is gone', () => {
    expect(headerFacts({ ...figuresOfRow(rowOf(runOf())).header }, 'UTC', NOW).map((f) => f.text)).toEqual(FACTS)
  })

  it('writes the dates from the run’s own start and end', () => {
    const run = runOf({ startedAt: instant(Date.UTC(2026, 10, 6, 9)), endedAt: instant(Date.UTC(2026, 10, 21, 15)) })
    const dates = (h: Parameters<typeof headerFacts>[0]): string | undefined => headerFacts(h, 'UTC', NOW).find((f) => f.field === 'dates')?.text
    expect(dates({ ...figuresOfView(viewOf(run)).header })).toBe('Nov 6 → Nov 21')
    expect(dates({ ...figuresOfRow(rowOf(run)).header })).toBe('Nov 6 → Nov 21')
  })
})

describe('the breadcrumb', () => {
  const noop = (): void => undefined
  it('reads All projects › project › title once the call names them, for that run only', () => {
    const names: RecordNames = { runId: 'r-1', project: 'billing-api', projectId: 'p-2', title: 'Add retry' }
    expect(breadcrumbsFor({ screen: 'record', runId: 'r-1' }, noop, names).map((s) => s.label)).toEqual(['All projects', 'billing-api', 'Add retry'])
    expect(breadcrumbsFor({ screen: 'record', runId: 'r-2' }, noop, names).map((s) => s.label)).toEqual(['All projects', 'Project', 'Run'])
  })

  it('leads All projects to the Index and the project\u2019s name to that project', () => {
    const went: unknown[] = []
    const crumbs = breadcrumbsFor({ screen: 'record', runId: 'r-1' }, (r) => went.push(r), { runId: 'r-1', project: 'p', projectId: 'p-1', title: 't' })
    crumbs[0]?.onClick?.()
    crumbs[1]?.onClick?.()
    expect(went).toEqual([{ screen: 'index' }, { screen: 'project', projectId: 'p-1' }])
    expect(crumbs[2]?.onClick).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------------------------
// The screen over a scripted client.

const META: ReplyMeta = { indexVersion: 1, scanning: false, elapsed: duration(3) }

function scripted(answer: () => Reply<RecordView>) {
  const handlers = new Set<(e: ReaderEvent) => void>()
  let release: (() => void) | null = null
  const asked: string[] = []
  const unbuilt = (): Promise<never> => Promise.reject(new Error('not used by the record page'))
  const client = {
    getRecordView: (params: { runId: string }) => {
      asked.push(params.runId)
      return new Promise<Reply<RecordView>>((done) => {
        release = () => {
          done(answer())
        }
      })
    },
    subscribe(handler: (e: ReaderEvent) => void) {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
    getIndexView: unbuilt,
    search: unbuilt,
    getProjectView: unbuilt,
    getProjectTrends: unbuilt,
    getDeliveryView: unbuilt,
    getRecordSteps: unbuilt,
    getStepDetail: unbuilt,
    getShareSummary: unbuilt,
    getCompareView: unbuilt,
    getSourcesView: unbuilt,
    addSource: unbuilt,
    relabelSource: unbuilt,
    removeSource: unbuilt,
    rescanSources: unbuilt,
    cancelScan: unbuilt,
    getScanStatus: unbuilt,
    setStoragePolicy: unbuilt,
  } as unknown as ReaderClient
  return {
    client,
    asked,
    async reply() {
      await act(async () => {
        release?.()
        await Promise.resolve()
      })
    },
    emit(e: ReaderEvent) {
      act(() => {
        for (const h of [...handlers]) h(e)
      })
    },
  }
}

const textOf = (field: string): string => screen.getByTestId('record-header').querySelector(`[data-field="${field}"]`)?.textContent ?? ''
const cellValue = (label: string): string => screen.getAllByTestId('stat-cell').find((c) => c.dataset['label'] === label)?.querySelector('[data-slot="value"]')?.textContent ?? ''
const less = (o: object, keys: readonly string[]): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)))
const FIELDS = ['model', 'runner', 'source', 'dates', 'wall', 'active', 'steps', 'sub-agents', 'turns']
const lastMark = (): Record<string, unknown> => {
  const entry = performance.getEntriesByName('runs:record-page').at(-1)
  const detail: unknown = entry !== undefined && 'detail' in entry ? entry.detail : null
  if (typeof detail !== 'object' || detail === null) throw new Error('no runs:record-page mark')
  return { ...detail }
}

describe('the record page', () => {
  it('shows a skeleton until the reply comes, then the header and strip, Est. $ first', async () => {
    const s = scripted(() => ({ ok: true, value: viewOf(runOf()), meta: META }))
    const crumbs: (RecordNames | null)[] = []
    render(<RecordScreen client={s.client} runId={ID} onCrumbs={(c) => crumbs.push(c)} />)
    expect(screen.getByTestId('screen-record').dataset['state']).toBe('loading')
    expect(screen.getByTestId('record-title-skeleton')).toBeTruthy()
    expect(textOf('cost')).toBe('—')
    expect(screen.getAllByTestId('stat-cell').every((c) => c.dataset['status'] === 'loading')).toBe(true)

    await s.reply()
    expect(screen.getByTestId('screen-record').dataset['state']).toBe('view')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Add retry to webhook sender')
    expect(textOf('cost')).toBe('Est. $3.20')
    expect(textOf('tokens')).toBe('4.1M tok')
    expect(screen.getAllByTestId('stat-cell')[0]?.dataset['label']).toBe('Est. $')
    expect(cellValue('Est. $')).toBe('$3.20')
    expect(FIELDS.map(textOf)).toEqual(['claude-opus', 'Claude Code', 'dana-mbp', dateSpanText(START, START + 72 * 60_000), 'wall 1h 12m', 'active 41m', '164 steps', '2 sub-agents', '3 turns'])
    expect(crumbs.at(-1)).toEqual({ runId: ID, project: 'billing-api', projectId: expect.any(String) as string, title: 'Add retry to webhook sender' })
    // No plan reading and no % anywhere on the page.
    const text = screen.getByTestId('screen-record').textContent
    expect(text).not.toMatch(/plan|%/i)
  })

  it('shows a tool’s tokens when its cell is hovered, and the price table on the hero', async () => {
    const s = scripted(() => ({ ok: true, value: viewOf(runOf()), meta: META }))
    render(<RecordScreen client={s.client} runId={ID} onCrumbs={() => undefined} />)
    await s.reply()
    const read = screen.getAllByTestId('stat-cell').find((c) => c.dataset['label'] === 'Read')
    if (read === undefined) throw new Error('no Read cell')
    fireEvent.mouseEnter(read)
    const tipId = read.getAttribute('aria-describedby')
    expect(tipId).not.toBeNull()
    expect(screen.getByRole('tooltip').id).toBe(tipId)
    expect(screen.getByRole('tooltip').textContent).toBe('1.2M tok')
    fireEvent.mouseLeave(read)
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(read.getAttribute('aria-describedby')).toBeNull()
    fireEvent.mouseEnter(screen.getByTestId('record-hero'))
    expect(screen.getByRole('tooltip').textContent).toBe(`price table ${V}`)
  })

  it('keeps the hero tooltip inside the right edge without flipping left of the hero', async () => {
    const s = scripted(() => ({ ok: true, value: viewOf(runOf()), meta: META }))
    render(<RecordScreen client={s.client} runId={ID} onCrumbs={() => undefined} />)
    await s.reply()
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1280)
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(800)
    const hero = screen.getByTestId('record-hero')
    hero.getBoundingClientRect = () => ({ left: 1140, right: 1262, top: 20, bottom: 70, width: 122, height: 50, x: 1140, y: 20, toJSON: () => ({}) })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(180)
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(28)
    fireEvent.mouseEnter(hero)
    const tip = screen.getByRole('tooltip')
    expect(Number.parseInt(tip.style.left, 10)).toBe(1280 - 4 - 180)
  })

  it('reads Est. — in the header and strip for a run with no price, and $X+ (N unpriced) for a partial one', async () => {
    const none = scripted(() => ({ ok: true, value: viewOf(runOf({ costEstimate: NONE })), meta: META }))
    render(<RecordScreen client={none.client} runId={ID} onCrumbs={() => undefined} />)
    await none.reply()
    expect(textOf('cost')).toBe('Est. —')
    expect(cellValue('Est. $')).toBe('Est. —')
    expect(screen.getByTestId('screen-record').textContent).not.toContain('$0')
    cleanup()

    const partial = scripted(() => ({ ok: true, value: viewOf(runOf({ costEstimate: PARTIAL })), meta: META }))
    render(<RecordScreen client={partial.client} runId={ID} onCrumbs={() => undefined} />)
    await partial.reply()
    expect(`${textOf('cost')} ${textOf('cost-note')}`).toBe('Est. $41.20+ (3 unpriced)')
    const est = screen.getAllByTestId('stat-cell')[0]
    expect(est?.textContent).toBe('Est. $$41.20+(3 unpriced)')
  })

  it('keeps a long unpriced reason off the title and strip rows and exposes it on focus', async () => {
    const why = 'codex-auto-review is a Codex internal model with no public API price; gpt-6.3-astra cache writes have no recorded retention window.'
    const costEstimate: CostEstimate = { kind: 'unpriced', unpricedModels: ['codex-auto-review', 'gpt-6.3-astra'], why, priceTableVersion: V }
    const s = scripted(() => ({ ok: true, value: viewOf(runOf({ costEstimate })), meta: META }))
    render(<RecordScreen client={s.client} runId={ID} onCrumbs={() => undefined} />)
    await s.reply()

    const hero = screen.getByTestId('record-hero')
    const cell = screen.getByRole('group', { name: /^Est\. \$:/ })
    expect(textOf('cost')).toBe('Est. —')
    expect(cellValue('Est. $')).toBe('Est. —')
    for (const target of [hero, cell]) {
      expect(target.textContent).toContain('(unpriced)')
      expect(target.textContent).not.toContain(why)
      fireEvent.focus(target)
      expect(screen.getByRole('tooltip').textContent).toContain(why)
      fireEvent.blur(target)
    }
  })

  it('opens a run whose file is gone from its index row, and the river band says so', async () => {
    const run = runOf()
    const missing: ApiError = { kind: 'log-file-missing', runId: ID, path: absPath('/logs/run-06.jsonl'), row: rowOf(run) }
    const s = scripted(() => ({ ok: false, error: missing }))
    const crumbs: (RecordNames | null)[] = []
    render(<RecordScreen client={s.client} runId={ID} onCrumbs={(c) => crumbs.push(c)} />)
    await s.reply()
    expect(screen.getByTestId('screen-record').dataset['state']).toBe('missing')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(run.title)
    expect(textOf('cost')).toBe('Est. $3.20')
    expect(textOf('tokens')).toBe('4.1M tok')
    expect(FIELDS.map(textOf)).toEqual(['claude-opus', 'Claude Code', 'dana-mbp', dateSpanText(START, START + 72 * 60_000), 'wall 1h 12m', 'active 41m', '164 steps', '2 sub-agents', '3 turns'])
    expect(['Read', 'Command', 'Edit', 'Web', 'Waits'].map(cellValue)).toEqual(['42', '37', '61', '22', '2 · 1m 36s'])
    expect(screen.getByTestId('record-missing').textContent).toBe(MISSING_TEXT)
    expect(screen.getByTestId('screen-record').textContent).not.toContain('/logs/')
    expect(crumbs.at(-1)).toEqual({ runId: ID, project: 'billing-api', projectId: expect.any(String) as string, title: run.title })
  })

  it('marks the reply as it came, not the page’s reading of it, and leaves out every path', async () => {
    const rootSession = { id: 'root-1', logFilePath: absPath('/logs/run-06.jsonl'), cwd: absPath('/work/billing') } as unknown as Session
    const run = runOf({ rootSession, filesTouched: [absPath('/work/billing/retry.ts')] })
    const view = viewOf(run)
    const s = scripted(() => ({ ok: true, value: view, meta: META }))
    render(<RecordScreen client={s.client} runId={ID} onCrumbs={() => undefined} />)
    await s.reply()
    const mark = lastMark()
    expect(Object.keys(mark).sort()).toEqual(['failedSteps', 'limitStops', 'playbackMode', 'projectName', 'run', 'runId', 'state', 'statsStrip'])
    expect(mark).toMatchObject({ runId: ID, state: 'view', playbackMode: 'short', projectName: 'billing-api', statsStrip: view.statsStrip })
    expect(mark['run']).toEqual(less(run, ['rootSession', 'filesTouched']))
    expect(JSON.stringify(mark)).not.toMatch(/\/logs\/|\/work\//)
    cleanup()

    const missing: ApiError = { kind: 'log-file-missing', runId: ID, path: absPath('/logs/run-06.jsonl'), row: rowOf(runOf()) }
    const gone = scripted(() => ({ ok: false, error: missing }))
    render(<RecordScreen client={gone.client} runId={ID} onCrumbs={() => undefined} />)
    await gone.reply()
    expect(lastMark()).toEqual({ runId: ID, state: 'missing', row: less(rowOf(runOf()), ['rootFilePath']) })
  })

  it('reads Loading on a new run id, never the last run’s figures under the new id', async () => {
    const s = scripted(() => ({ ok: true, value: viewOf(runOf()), meta: META }))
    const crumbs: (RecordNames | null)[] = []
    const view = render(<RecordScreen client={s.client} runId={ID} onCrumbs={(c) => crumbs.push(c)} />)
    await s.reply()
    expect(crumbs.at(-1)?.runId).toBe(ID)
    const other = 'claude_code:run-07'
    performance.clearMarks('runs:record-page')
    view.rerender(<RecordScreen client={s.client} runId={other} onCrumbs={(c) => crumbs.push(c)} />)
    expect(screen.getByTestId('screen-record').dataset['state']).toBe('loading')
    expect(crumbs.at(-1)).toBeNull()
    expect(performance.getEntriesByName('runs:record-page')).toHaveLength(0)
    expect(s.asked).toEqual([ID, other])
  })

  it('asks again on index-changed after not-found', async () => {
    let found = false
    const s = scripted(() => (found ? { ok: true, value: viewOf(runOf()), meta: META } : { ok: false, error: { kind: 'not-found', what: 'run', id: ID } }))
    render(<RecordScreen client={s.client} runId={ID} onCrumbs={() => undefined} />)
    await s.reply()
    expect(screen.getByTestId('screen-record').dataset['state']).toBe('error')
    expect(screen.getByTestId('record-error').textContent).toContain('Run not found')
    // One alert: the header says it, and the strip below stays quiet.
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    found = true
    s.emit({ kind: 'index-changed', indexVersion: 2 } as ReaderEvent)
    await s.reply()
    expect(s.asked).toHaveLength(2)
    expect(screen.getByTestId('screen-record').dataset['state']).toBe('view')
  })
})
