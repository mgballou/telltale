// getRecordView's reply: playback mode, the first page, the stats strip's tool tokens.
// The run is the package's fictional Claude Code fixture, read in full as the reader reads it.

import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { absPath, assembleClaudeRun, claudeSessionFile, duration, instant, projectId, sourceId, stepId } from 'agent-logs'
import type { Project, RunRecord } from 'agent-logs'
import type { RecordRow } from '../src/reader/api'
import { nodeFileAccess } from 'agent-logs/node'
import { describe, expect, it } from 'vitest'

import { readCursor, rowsIn } from '../src/reader/record-steps'
import { FIRST_PAGE_STEPS, firstPageOf, playbackModeOf, recordViewOf, rowsOf, statsOf } from '../src/reader/record-view'

const ROOT = absPath(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'packages', 'agent-logs', 'fixtures', 'runs', 'claude'))
const SLUG = '-home-dev-projects-example-app'
const SESSION = '00000000-0000-4000-8000-000000000101'
const PROJECT: Project = {
  id: projectId('/home/dev/projects/example-app'),
  name: 'example-app',
  repoRoot: absPath('/home/dev/projects/example-app'),
  worktreePaths: [],
  galaxyCenter: { x: 0, y: 0 },
  galaxyRadius: 1,
}
const HOUR = 3_600_000

async function fixtureRun(): Promise<RunRecord> {
  const files = nodeFileAccess()
  const open = async (rel: string) => {
    const f = await claudeSessionFile(files, ROOT, rel, sourceId('src-a'), instant(0))
    if (f === null) throw new Error(rel)
    return f
  }
  const sub = await open(join(SLUG, SESSION, 'subagents', 'agent-a0000000000000101.jsonl'))
  const assembler = await assembleClaudeRun(files, await open(join(SLUG, `${SESSION}.jsonl`)), [sub], {
    sourceId: sourceId('src-a'),
    sourceLabel: 'devbox',
    project: PROJECT,
    keep: 'full',
  })
  return assembler.finish()
}

const reshaped = (r: RunRecord, wallMs: number, steps: number): RunRecord => ({ ...r, run: { ...r.run, wallDuration: duration(wallMs), stepCount: steps } })

describe('getRecordView: the reply', () => {
  it('plays back short at 4 h or less, or at 300 steps or fewer; long past both', async () => {
    const r = await fixtureRun()
    expect(playbackModeOf(reshaped(r, 4 * HOUR, 5000))).toBe('short')
    expect(playbackModeOf(reshaped(r, 4 * HOUR + 1, 300))).toBe('short')
    expect(playbackModeOf(reshaped(r, 4 * HOUR + 1, 301))).toBe('long')
    expect(playbackModeOf(reshaped(r, 15 * 24 * HOUR, 2530))).toBe('long')
  })

  it('puts the whole run in the first page at 1,000 steps or fewer, waits and all, and pages past that', async () => {
    const r = await fixtureRun()
    const rows = rowsOf(r)
    expect(rows).toHaveLength(r.steps.length + r.waits.length)
    expect(firstPageOf(r.run.id, rows, 'x')).toMatchObject({ rows, totalInWindow: rows.length, nextCursor: null, window: null })
    const step = r.steps[0]
    const wait = r.waits[0]
    if (step === undefined || wait === undefined) throw new Error('no step or wait')
    // 1,000 steps with a wait after every tenth: 1,100 rows, all in the first page.
    const run = (steps: number): RecordRow[] =>
      Array.from({ length: steps }, (_, i): RecordRow[] => {
        const row: RecordRow = { kind: 'step', step: { ...step, id: stepId(`s${String(i)}`) } }
        return i % 10 === 9 ? [row, { kind: 'wait', wait: { ...wait, id: `w${String(i)}` } }] : [row]
      }).flat()
    const whole = run(FIRST_PAGE_STEPS)
    expect(whole.length).toBeGreaterThan(FIRST_PAGE_STEPS)
    expect(firstPageOf(r.run.id, whole, 'x')).toMatchObject({ totalInWindow: whole.length, nextCursor: null })
    expect(firstPageOf(r.run.id, whole, 'x').rows).toHaveLength(whole.length)
    // One step more: the first page stops before it, and a cursor names the rest.
    const more = run(FIRST_PAGE_STEPS + 1)
    const page = firstPageOf(r.run.id, more, 'x')
    expect(page.rows.filter((x) => x.kind === 'step')).toHaveLength(FIRST_PAGE_STEPS)
    expect(page.rows).toHaveLength(whole.length)
    expect(page.totalInWindow).toBe(more.length)
    expect(page.nextCursor).not.toBeNull()
  })

  it('keeps rows in time order, waits among the steps, and leaves output and diff text out', async () => {
    const r = await fixtureRun()
    const rows = rowsOf(r)
    const at = rows.map((x) => Number(x.kind === 'step' ? x.step.startedAt : x.wait.startedAt))
    expect(at).toEqual([...at].sort((a, b) => a - b))
    expect(rows.filter((x) => x.kind === 'wait')).toHaveLength(r.waits.length)
    for (const x of rows) if (x.kind === 'step') expect(Object.keys(x.step)).not.toContain('outputPreview')
    for (const x of rows) if (x.kind === 'step') expect(Object.keys(x.step)).not.toContain('diffPreview')
  })

  it("sums each category's tokenShareTotal into the stats strip, and takes the rest from the run", async () => {
    const r = await fixtureRun()
    const stats = statsOf(r)
    const read = r.steps.filter((s) => s.category === 'Read').reduce((n, s) => n + s.tokenShareTotal, 0)
    expect(read).toBeGreaterThan(0)
    expect(stats.toolTokens.Read).toBe(read)
    expect(Object.values(stats.toolTokens).reduce<number>((n, t) => n + (typeof t === 'number' ? t : Number.NaN), 0)).toBe(r.steps.reduce((n, s) => n + s.tokenShareTotal, 0))
    expect(stats).toMatchObject({ stepCount: r.run.stepCount, subAgentCount: r.run.subAgentCount, waitCount: r.run.waitCount, turnCount: r.run.turnCount, tokensTotal: r.run.tokensTotal })
    const view = recordViewOf(r, PROJECT, rowsOf(r), 'x')
    expect(view.project).toBe(PROJECT)
    expect(view.subAgents).toBe(r.subAgents)
  })
})

describe('a tool’s tokens', () => {
  it('sums the steps that have a figure, and is unmeasured when none of the tool’s steps has', async () => {
    const r = await fixtureRun()
    const none = { kind: 'unmeasured', why: 'the API call carried no usage' } as const
    const reads = r.steps.filter((s) => s.category === 'Read')
    const without = (left: number): RunRecord => {
      const kept = new Set(reads.slice(0, left))
      return { ...r, steps: r.steps.map((s) => (s.category !== 'Read' || kept.has(s) ? s : { ...s, tokenShare: none, tokenShareTotal: 0 })) }
    }
    expect(reads.length).toBeGreaterThan(1)
    expect(statsOf(without(1)).toolTokens.Read).toBe(reads[0]?.tokenShareTotal)
    expect(statsOf(without(0)).toolTokens.Read).toEqual(none)
    expect(statsOf({ ...r, steps: r.steps.filter((s) => s.category !== 'Read') }).toolTokens.Read).toBe(0)
  })
})

describe('rowsIn', () => {
  it('keeps rows that start inside the window, its end left out, and the root session keeps every wait', async () => {
    const r = await fixtureRun()
    const step = r.steps[0]
    const wait = r.waits[0]
    if (step === undefined || wait === undefined) throw new Error('no step or wait')
    const at = (ms: number) => instant(Date.parse('2026-11-20T09:00:00Z') + ms)
    const other = r.subAgents[0]?.id
    if (other === undefined) throw new Error('no sub-agent')
    const rows: RecordRow[] = [
      { kind: 'step', step: { ...step, id: stepId('a'), startedAt: at(0) } },
      { kind: 'step', step: { ...step, id: stepId('b'), startedAt: at(10), sessionId: other } },
      { kind: 'wait', wait: { ...wait, id: 'w', startedAt: at(20) } },
      { kind: 'step', step: { ...step, id: stepId('c'), startedAt: at(30) } },
    ]
    const root = r.run.rootSession.id
    const ids = (xs: readonly RecordRow[]) => xs.map((x) => (x.kind === 'step' ? x.step.id : x.wait.id))
    expect(ids(rowsIn(rows, { window: { start: at(0), end: at(30) }, sessionIds: null }, root))).toEqual(['a', 'b', 'w'])
    expect(ids(rowsIn(rows, { window: { start: at(10), end: at(20) }, sessionIds: null }, root))).toEqual(['b'])
    expect(ids(rowsIn(rows, { window: null, sessionIds: [root] }, root))).toEqual(['a', 'w', 'c'])
    expect(ids(rowsIn(rows, { window: null, sessionIds: [other] }, root))).toEqual(['b'])
    expect(rowsIn(rows, { window: null, sessionIds: null }, root)).toBe(rows)
  })

  it('reads back only the cursors it makes', () => {
    expect(readCursor('12.abc.def')).toEqual({ offset: 12, stampKey: 'abc', filterKey: 'def' })
    for (const bad of ['', '12@/home/x', '-1.a.b', '1.a', '1.A.b', '99999999999999999999.a.b']) expect(readCursor(bad), bad).toBeNull()
  })
})
