import { readdirSync } from 'node:fs'
import { resolve } from 'node:path'

import type { FileAccess, RunRecord } from 'agent-logs'
import { absPath, claudeSessionFile, instant, parseClaudeLine, projectId, readLines, RunAssembler, sourceId } from 'agent-logs'
import { nodeFileAccess } from 'agent-logs/node'
import { describe, expect, it } from 'vitest'

import {
  canonicalOf, contentHashOf, isSharedModel, KNOWN_TOOLS, MCP_TOOL, OTHER_MODEL, OTHER_TOOL, readShareSummary,
  sharedModelOf, SHARED_TOOLS, sharedToolOf, shareSummaryOf,
} from '../src/index.js'
import type { ShareSummary } from '../src/index.js'
import { madeUpRun, plantedRun, SECRETS } from './made-up-run.js'

/** Every string in a value, keys too. */
function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (typeof value !== 'object' || value === null) return []
  return Object.entries(value).flatMap(([key, held]) => [...(Array.isArray(value) ? [] : [key]), ...stringsIn(held)])
}

const FIELDS = [
  'version', 'runner', 'models', 'startedAt', 'wallMs', 'activeMs', 'tokens', 'cost', 'lanes', 'steps', 'waits', 'idleGaps',
  'lane', 'at', 'ms', 'category', 'tool', 'failed', 'kind', 'input', 'output', 'cacheRead', 'cacheWrite', 'dollars',
  'unpriced', 'pricesAsOf',
]
const WORDS = [
  'claude_code', 'codex', 'agy', 'Read', 'Command', 'Edit', 'Web', 'Agent', 'Other', 'measured', 'unmeasured',
  'priced', 'partial', 'unpriced', ...SHARED_TOOLS,
]
const isPublic = (text: string): boolean =>
  FIELDS.includes(text) || WORDS.includes(text) || isSharedModel(text) || /^\d{4}-\d\d-\d\d$/.test(text)

describe('shareSummaryOf', () => {
  it('lets no secret out of any text field', () => {
    const { record, fields } = plantedRun()
    expect(fields.size).toBeGreaterThan(25)
    const sent = canonicalOf(shareSummaryOf(record))
    for (const secret of [...SECRETS, 'PLANTED']) {
      expect(sent).not.toContain(secret)
      expect(sent).not.toContain(JSON.stringify(secret).slice(1, -1))
    }
    expect(stringsIn(JSON.parse(sent)).filter((text) => !isPublic(text))).toEqual([])
  })

  it('leaves out a field added to a run later', () => {
    const record = madeUpRun()
    const later = {
      ...record,
      note: 'PLANTED',
      run: { ...record.run, note: 'PLANTED' },
      steps: record.steps.map((step) => ({ ...step, note: 'PLANTED' })),
      subAgents: record.subAgents.map((agent) => ({ ...agent, note: 'PLANTED' })),
      waits: record.waits.map((wait) => ({ ...wait, note: 'PLANTED' })),
    }
    expect(canonicalOf(shareSummaryOf(later))).toBe(canonicalOf(shareSummaryOf(record)))
  })

  it('builds what the format accepts', () => {
    expect(readShareSummary(shareSummaryOf(madeUpRun()))).toMatchObject({ ok: true })
  })

  it('keeps what the run did', () => {
    const record = madeUpRun()
    const summary = shareSummaryOf(record)
    expect(summary).toMatchObject({
      version: 1, runner: 'claude_code', models: ['claude-sonnet-5-5', 'claude-haiku-5-5', OTHER_MODEL],
      startedAt: record.run.startedAt, wallMs: 72 * 60_000, activeMs: 51 * 60_000,
      tokens: { kind: 'measured', input: 214_000, output: 96_400, cacheRead: 5_830_000, cacheWrite: 402_000 },
      cost: { kind: 'partial', dollars: 3.047124, unpriced: 1, pricesAsOf: '2026-12-11' },
      waits: [{ at: 1_266_000, ms: 72_000 }, { at: 3_960_000, ms: 36_000 }],
      idleGaps: [{ at: 2_076_000, ms: 1_098_000 }],
    })
    expect(summary.steps).toHaveLength(record.steps.length)
    expect(summary.steps.filter((s) => s.failed)).toHaveLength(record.steps.filter((s) => s.isError).length)
    expect(summary.lanes.map((lane) => lane.at)).toEqual([360_000, 366_000, 3_240_000])
    for (const [i, agent] of record.subAgents.entries()) {
      expect(summary.steps.filter((s) => s.lane === i + 1)).toHaveLength(record.steps.filter((s) => s.sessionId === agent.id).length)
    }
  })

  it('keeps a missing count or price missing, never zero', () => {
    const record = madeUpRun()
    const run = {
      ...record.run,
      tokens: { kind: 'unmeasured' as const, why: 'PLANTED' },
      costEstimate: { kind: 'unmeasured' as const, why: 'PLANTED', priceTableVersion: 'PLANTED' },
    }
    const open = record.steps.map((step) => ({ ...step, duration: null, endedAt: null }))
    const summary = shareSummaryOf({ ...record, run, steps: open })
    expect(summary.tokens).toEqual({ kind: 'unmeasured' })
    expect(summary.cost).toEqual({ kind: 'unmeasured' })
    expect(summary.steps[0]?.ms).toBeNull()
    expect(readShareSummary(summary)).toMatchObject({ ok: true })
  })

  it('drops a price version that is not a date', () => {
    const record = madeUpRun()
    for (const priceTableVersion of ['PLANTED', '2026-02-31']) {
      const run = { ...record.run, costEstimate: { kind: 'unpriced' as const, unpricedModels: [], why: '', priceTableVersion } }
      expect(shareSummaryOf({ ...record, run }).cost).toEqual({ kind: 'unpriced', pricesAsOf: null })
    }
  })

  it('shares a run the log readers built', async () => {
    const summary = shareSummaryOf(await fixtureRun())
    expect(readShareSummary(summary)).toMatchObject({ ok: true })
    expect(summary.steps.length).toBeGreaterThan(3)
    expect(summary.lanes).toHaveLength(3)
    expect(stringsIn(summary).filter((text) => !isPublic(text))).toEqual([])
  })
})

/** The Claude Code fixture of `agent-logs`, read and assembled the way the app does it. */
async function fixtureRun(): Promise<RunRecord> {
  const root = resolve(import.meta.dirname, '../../agent-logs/fixtures/runs/claude')
  const files: FileAccess = nodeFileAccess()
  const source = sourceId('claude-local')
  const project = {
    id: projectId('example-app'), name: 'example-app', repoRoot: null, worktreePaths: [], galaxyCenter: { x: 0, y: 0 }, galaxyRadius: 1,
  }
  const paths = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((p) => p.endsWith('.jsonl')).sort((a, b) => a.length - b.length)
  const sessions = await Promise.all(paths.map((path) => claudeSessionFile(files, absPath(root), path, source, instant(0))))
  const [first, ...rest] = sessions.flatMap((session) => (session === null ? [] : [session]))
  if (first === undefined) throw new Error('no fixture')
  const assembler = new RunAssembler(first, { sourceId: source, sourceLabel: 'This PC', project, keep: 'full' })
  for (const session of rest) assembler.addSession(session)
  for (const session of [first, ...rest]) {
    let n = 0
    for await (const chunk of readLines(files, session.file.path, 0)) {
      for (const line of chunk.lines) {
        const parsed = parseClaudeLine(line, (n += 1))
        if (parsed.kind === 'record') assembler.addEvent(session.head.sessionId, parsed.event)
      }
    }
  }
  return assembler.finish()
}

describe('names', () => {
  it('keeps a listed tool and hides every other name', () => {
    expect(KNOWN_TOOLS.map(sharedToolOf)).toEqual([...KNOWN_TOOLS])
    expect(sharedToolOf('mcp__quiet-harbor__read')).toBe(MCP_TOOL)
    for (const name of ['quiet-harbor', 'bash', 'Bash ', 'constructor', '__proto__', '']) expect(sharedToolOf(name)).toBe(OTHER_TOOL)
  })

  it('keeps a public model and hides every other name', () => {
    const kept = ['claude-opus-5-5', 'claude-sonnet-5', 'claude-3-5-sonnet', 'gpt-6-astra', 'gpt-5.6-sol', 'gemini-3.8-flash-high']
    expect(kept.map(sharedModelOf)).toEqual(kept)
    expect(sharedModelOf('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5')
    const hidden = ['quiet-harbor-7b', 'gpt-6-quiet-harbor', 'claude-opus-5-5 quiet', 'x/claude-opus-5-5', 'claude-opus-5\nquiet', '', '<synthetic>']
    for (const name of hidden) expect(sharedModelOf(name)).toBe(OTHER_MODEL)
  })
})

describe('the content hash', () => {
  it('is the same for the same run, whatever order its parts come in', () => {
    const record = madeUpRun()
    const turned = { ...record, steps: [...record.steps].reverse(), subAgents: [...record.subAgents].reverse(), waits: [...record.waits].reverse() }
    const canonical = canonicalOf(shareSummaryOf(record))
    expect(canonicalOf(shareSummaryOf(turned))).toBe(canonical)
    expect(canonicalOf(reversedKeys(shareSummaryOf(record)) as ShareSummary)).toBe(canonical)
    expect(contentHashOf(canonical)).toMatch(/^[0-9a-f]{64}$/)
  })

  it('changes when the run does', () => {
    const summary = shareSummaryOf(madeUpRun())
    const longer = { ...summary, wallMs: summary.wallMs + 1 }
    expect(contentHashOf(canonicalOf(longer))).not.toBe(contentHashOf(canonicalOf(summary)))
  })
})

function reversedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(reversedKeys)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).reverse().map(([key, held]) => [key, reversedKeys(held)]))
}
