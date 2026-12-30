import { readFileSync, readdirSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { beforeAll, describe, expect, it } from 'vitest'

import type { AgySummaryRow } from '../../src/agy-head.js'
import { agySummariesById, readAgyHead } from '../../src/agy-head.js'
import type { RunAssemblerOptions, RunRecord, SessionFile } from '../../src/assemble/index.js'
import {
  RunAssembler,
  agyRunOf,
  agySessionFile,
  assembleAgyRun,
  assembleCodexRun,
  codexRunOf,
  codexSessionFile,
  codexTokenSums,
} from '../../src/assemble/index.js'
import { RunAssemblyError } from '../../src/errors.js'
import { parseAgyLine } from '../../src/events/agy.js'
import { parseClaudeLine } from '../../src/events/claude.js'
import { nodeFileAccess } from '../../src/node/file-access-node.js'
import type { FileAccess } from '../../src/file-access.js'
import type { TokenSums } from '../../src/pricing.js'
import { priceUsageAt } from '../../src/pricing.js'
import type { AbsPath, SessionId } from '../../src/primitives.js'
import { absPath, instant, projectId, sessionId, sourceId } from '../../src/primitives.js'
import type { Step } from '../../src/types/step.js'
import { leaksIn } from '../leaks.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(HERE, '..', '..', 'fixtures', 'runs')

const OPTIONS = (keep: 'summary' | 'full'): RunAssemblerOptions => ({
  sourceId: sourceId('local'),
  sourceLabel: 'This PC',
  project: {
    id: projectId('example-app'),
    name: 'example-app',
    repoRoot: absPath('/home/dev/projects/example-app'),
    worktreePaths: [],
    galaxyCenter: { x: 0, y: 0 },
    galaxyRadius: 1,
  },
  keep,
})

const tokens = (inputTokens: number, outputTokens: number, cacheReadTokens: number): TokenSums => ({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
})

const stepsOf = (record: RunRecord, session: SessionId): readonly Step[] =>
  record.steps.filter((s) => s.sessionId === session)

const dollarsOf = (record: RunRecord): number => {
  const cost = record.run.costEstimate
  if (cost.kind !== 'priced') throw new Error(`run cost is ${cost.kind}`)
  return cost.dollars
}

/* ================================================================ Codex == */

const CODEX_DIR = join(FIXTURES, 'codex', '2026', '11', '20')
const D1 = sessionId('00000000-0000-4000-8000-0000000000d1')
const D2 = sessionId('00000000-0000-4000-8000-0000000000d2')
const D3 = sessionId('00000000-0000-4000-8000-0000000000d3')
const rollout = (time: string, id: string): AbsPath =>
  absPath(join(CODEX_DIR, `rollout-2026-11-20T${time}-${id}.jsonl`))
const CODEX_PATHS = [rollout('10-00-00', D1), rollout('10-00-07', D2), rollout('10-00-30', D3)]

const codexAt = (hms: string): number => Date.parse(`2026-11-20T${hms}Z`)

async function codexFiles(): Promise<readonly SessionFile[]> {
  const files = nodeFileAccess()
  const loaded = await Promise.all(CODEX_PATHS.map((p) => codexSessionFile(files, p, sourceId('local'), instant(0))))
  return loaded.map((f, i) => {
    if (f === null) throw new Error(`no rollout at ${String(CODEX_PATHS[i])}`)
    return f
  })
}

async function codexRun(keep: 'summary' | 'full', withSubs: readonly SessionId[] = [D2, D3]): Promise<RunAssembler> {
  const all = await codexFiles()
  const root = all.find((f) => f.head.sessionId === D1)
  if (root === undefined) throw new Error('no root rollout')
  const subs = all.filter((f) => withSubs.includes(f.head.sessionId))
  return assembleCodexRun(nodeFileAccess(), root, subs, OPTIONS(keep))
}

/* per call, after cached input is taken out of input */
const ROOT_TOKENS = tokens(2000 + 1000 + 500 + 500 + 1000, 300 + 500 + 40 + 90 + 60, 10000 + 12000 + 13000 + 13500 + 14000)
const FORK_TOKENS = tokens(1000 + 500, 70 + 30, 8000 + 9000)
const GUARDIAN_TOKENS = tokens(1000 + 1200, 50 + 40, 2000 + 2000)

describe('assembleCodexRun', () => {
  let assembler: RunAssembler
  let record: RunRecord

  beforeAll(async () => {
    assembler = await codexRun('full')
    record = assembler.finish()
  })

  it('keeps Codex cache writes out of base input and marks unknown retention unpriced', async () => {
    const files = nodeFileAccess()
    const root = (await codexFiles())[0]
    if (root === undefined) throw new Error('no Codex rollout fixture')
    const baselineAssembler = await assembleCodexRun(files, root, [], OPTIONS('full'))
    const baseline = baselineAssembler.finish()
    const original = readFileSync(root.file.path, 'utf8')
    const changed = original
      .replace('"model":"gpt-6.2-sol"', '"model":"gpt-5.6-sol"')
      .split('\n')
      .map((line) => {
        if (!line.includes('"response_id":"resp-d1-2"')) return line
        return line.replace('"cache_write_input_tokens":0', '"cache_write_input_tokens":50')
      })
      .join('\n')
    const withWrites: FileAccess = {
      ...files,
      readRange(_path, offset, length) {
        const bytes = new TextEncoder().encode(changed)
        return Promise.resolve(bytes.slice(offset, offset + length))
      },
    }
    const assembler = await assembleCodexRun(withWrites, root, [], OPTIONS('full'))
    const run = assembler.finish()
    const check = assembler.tokenCheck()
    expect(run.run.rootSession.ownTokens).toEqual({
      kind: 'measured',
      tokens: { ...ROOT_TOKENS, inputTokens: ROOT_TOKENS.inputTokens - 50, cacheWriteUnknownTokens: 50 },
    })
    expect(run.run.rootSession.ownCostEstimate).toMatchObject({
      kind: 'unpriced',
      why: 'cache-write retention window not recorded for gpt-5.6-sol',
    })
    const runCost = run.run.costEstimate
    expect(runCost.kind).toBe('unpriced')
    if (runCost.kind === 'unpriced') {
      expect(runCost.why).toContain('cache-write retention window not recorded for gpt-5.6-sol')
    }
    expect(check.holds).toBe(true)
    expect(check.runTokens.cacheWriteUnknownTokens).toBe(50)
    expect(check.stepTokens.cacheWriteUnknownTokens).toBe(50)
    expect(run.run.tokensTotal).toBe(baseline.run.tokensTotal)
    expect(run.steps.find((step) => step.callId === 'call-d1-2')?.tokenShare).toMatchObject({
      kind: 'measured',
      tokens: { cacheWriteUnknownTokens: 25 },
    })
    expect(run.steps.find((step) => step.callId === 'call-d1-2')?.costShare).toMatchObject({
      kind: 'unpriced',
      why: 'cache-write retention window not recorded for gpt-5.6-sol',
    })
  })

  it('keeps unknown-retention writes when duplicate response records are merged', async () => {
    const files = nodeFileAccess()
    const root = (await codexFiles())[0]
    if (root === undefined) throw new Error('no Codex rollout fixture')
    const original = readFileSync(root.file.path, 'utf8')
    const changed = original
      .replace('"model":"gpt-6.2-sol"', '"model":"gpt-5.6-sol"')
      .split('\n')
      .map((line) => {
        if (!line.includes('"response_id":"resp-d1-4"')) return line
        return line.replace('"cache_write_input_tokens":0', '"cache_write_input_tokens":56')
      })
      .join('\n')
    const withWrites: FileAccess = {
      ...files,
      readRange(_path, offset, length) {
        const bytes = new TextEncoder().encode(changed)
        return Promise.resolve(bytes.slice(offset, offset + length))
      },
    }
    const assembler = await assembleCodexRun(withWrites, root, [], OPTIONS('full'))
    const run = assembler.finish()
    expect(assembler.diagnostics.apiCalls).toBe(5)
    expect(run.run.rootSession.ownTokens).toMatchObject({
      kind: 'measured',
      tokens: { cacheWriteUnknownTokens: 56 },
    })
    expect(run.run.rootSession.ownCostEstimate).toMatchObject({
      kind: 'unpriced',
      why: 'cache-write retention window not recorded for gpt-5.6-sol',
    })
  })

  it('does not add writes from a duplicate response whose input total is unchanged', async () => {
    const files = nodeFileAccess()
    const root = (await codexFiles())[0]
    if (root === undefined) throw new Error('no Codex rollout fixture')
    const original = readFileSync(root.file.path, 'utf8')
    const changed = original
      .replace('"model":"gpt-6.2-sol"', '"model":"gpt-5.6-sol"')
      .split('\n')
      .map((line) => line.includes('"response_id":"resp-d1-4"') && line.includes('"output_tokens":90')
        ? line.replace('"cache_write_input_tokens":0', '"cache_write_input_tokens":56')
        : line)
      .join('\n')
    const withWrites: FileAccess = {
      ...files,
      readRange(_path, offset, length) {
        const bytes = new TextEncoder().encode(changed)
        return Promise.resolve(bytes.slice(offset, offset + length))
      },
    }
    const baselineAssembler = await assembleCodexRun(files, root, [], OPTIONS('full'))
    const baseline = baselineAssembler.finish()
    const assembler = await assembleCodexRun(withWrites, root, [], OPTIONS('full'))
    const run = assembler.finish()
    expect(assembler.diagnostics.apiCalls).toBe(5)
    expect(run.run.rootSession.ownTokens).toMatchObject({
      kind: 'measured',
      tokens: { cacheWriteUnknownTokens: 56 },
    })
    expect(run.run.tokensTotal).toBe(baseline.run.tokensTotal)
    expect(assembler.tokenCheck().holds).toBe(true)
    const total = (usage: TokenSums): number =>
      usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWrite5mTokens + usage.cacheWrite1hTokens + (usage.cacheWriteUnknownTokens ?? 0)
    expect(total(assembler.tokenCheck().runTokens)).toBe(total(baselineAssembler.tokenCheck().runTokens))
    expect(total(assembler.tokenCheck().stepTokens)).toBe(total(baselineAssembler.tokenCheck().stepTokens))
  })

  it.each(['first', 'second'] as const)('keeps legacy cache buckets when the duplicate count is on the %s row', async (cacheRow) => {
    const files = nodeFileAccess()
    const legacyPath = CODEX_PATHS[2]
    if (legacyPath === undefined) throw new Error('no legacy Codex rollout fixture')
    const original = readFileSync(String(legacyPath), 'utf8')
    const lines = original.split('\n')
    const duplicate = lines
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => line.includes('"type":"token_count"') && line.includes('"total_tokens":3050'))
    expect(duplicate).toHaveLength(2)
    const noCacheIndex = duplicate[cacheRow === 'first' ? 1 : 0]?.index
    const cacheIndex = duplicate[cacheRow === 'first' ? 0 : 1]?.index
    if (noCacheIndex === undefined || cacheIndex === undefined) throw new Error('missing duplicate legacy usage rows')
    lines[noCacheIndex] = lines[noCacheIndex]?.replaceAll(',"cached_input_tokens":2000,"cache_write_input_tokens":0', '') ?? ''
    lines[cacheIndex] = lines[cacheIndex]
      ?.replaceAll('"cached_input_tokens":2000', '"cached_input_tokens":56')
      .replaceAll('"cache_write_input_tokens":0', '"cache_write_input_tokens":56') ?? ''
    const changed = lines.join('\n').replace('"model":"gpt-6-luna"', '"model":"gpt-5.6-sol"')
    const withWrites: FileAccess = {
      ...files,
      readRange(path, offset, length) {
        if (path !== CODEX_PATHS[2]) return files.readRange(path, offset, length)
        const bytes = new TextEncoder().encode(changed)
        return Promise.resolve(bytes.slice(offset, offset + length))
      },
    }
    const root = (await codexFiles())[0]
    if (root === undefined) throw new Error('no Codex rollout fixture')
    const legacy = await codexSessionFile(withWrites, legacyPath, sourceId('local'), instant(0))
    if (legacy === null) throw new Error('no legacy Codex rollout fixture')
    const baselineLegacy = await codexSessionFile(files, legacyPath, sourceId('local'), instant(0))
    if (baselineLegacy === null) throw new Error('no legacy Codex rollout fixture')
    const baseline = (await assembleCodexRun(files, root, [baselineLegacy], OPTIONS('full'))).finish()
    const run = (await assembleCodexRun(withWrites, root, [legacy], OPTIONS('full'))).finish()
    const guardian = run.subAgents.find((agent) => agent.id === D3)
    expect(run.run.tokensTotal).toBe(baseline.run.tokensTotal)
    expect(guardian?.tokens).toMatchObject({ kind: 'measured', tokens: { cacheReadTokens: 2056, cacheWriteUnknownTokens: 56 } })
    if (guardian?.tokens.kind === 'measured') {
      const { inputTokens, outputTokens, cacheReadTokens, cacheWrite5mTokens, cacheWrite1hTokens, cacheWriteUnknownTokens = 0 } = guardian.tokens.tokens
      expect(inputTokens + outputTokens + cacheReadTokens + cacheWrite5mTokens + cacheWrite1hTokens + cacheWriteUnknownTokens).toBe(6290)
    }
    expect(guardian?.costEstimate).toMatchObject({
      kind: 'unpriced',
      why: 'cache-write retention window not recorded for gpt-5.6-sol',
    })
  })

  it('joins every sub-agent to its run through payload.session_id', async () => {
    const all = await codexFiles()
    expect(all.map(codexRunOf)).toEqual([D1, D1, D1])
    expect(record.subAgents.map((s) => s.id).sort()).toEqual([D2, D3])
    expect(record.run.subAgentCount).toBe(2)
  })

  it('takes the first session_meta and passes over a fork’s copied history', () => {
    const fork = record.subAgents.find((s) => s.id === D2)
    /* the copied lines carry the parent’s 10:00:00 start; the fork’s own start is 10:00:07.1 */
    expect(fork?.parentSessionId).toBe(D1)
    expect(fork?.agentType).toBe('worker')
    expect(fork?.depth).toBe(1)
    expect(stepsOf(record, D2).map((s) => s.callId)).toEqual(['call-d2-1'])
    expect(assembler.diagnostics.copiedHistoryLines).toBe(4)
    expect(assembler.diagnostics.duplicateToolCalls).toBe(0)
  })

  it('joins a spawn to its child by task name, and never a guardian by nearness', async () => {
    const spawn = record.steps.find((s) => s.callId === 'call-d1-2')
    expect(spawn?.category).toBe('Agent')
    const fork = record.subAgents.find((s) => s.id === D2)
    const guardian = record.subAgents.find((s) => s.id === D3)
    expect(fork?.spawnStepId).toBe(spawn?.id)
    expect(fork?.startedAt).toBe(codexAt('10:00:06.500'))
    expect(guardian?.spawnStepId).toBeNull()
    if (spawn?.category === 'Agent') expect(spawn.spawnedSessionId).toBe(D2)

    /* with the fork left out, the spawn is free 23.5 s before the guardian starts, and still not taken */
    const alone = (await codexRun('full', [D3])).finish()
    expect(alone.subAgents.map((s) => s.spawnStepId)).toEqual([null])
    expect(alone.run.subAgentCount).toBe(2)
  })

  it('reads usage from token_usage_record, deduped on response_id, with cached input taken out', () => {
    expect(codexTokenSums({ inputTokens: 12000, cachedInputTokens: 10000, cacheWriteInputTokens: 0, outputTokens: 300, reasoningOutputTokens: 100, totalTokens: 12300 })).toEqual(tokens(2000, 300, 10000))
    const root = record.run.rootSession
    expect(root.ownTokens).toEqual({ kind: 'measured', tokens: ROOT_TOKENS })
    /* resp-d1-4 is written twice; the larger output (90) is kept, once */
    expect(assembler.diagnostics.apiCalls).toBe(5 + 2 + 2)
    expect(assembler.diagnostics.records).toBe(6 + 2 + 2)
  })

  it('falls back to token_count in a rollout with no token_usage_record, counting a repeated count once', () => {
    const guardian = record.subAgents.find((s) => s.id === D3)
    expect(guardian?.tokens).toEqual({ kind: 'measured', tokens: GUARDIAN_TOKENS })
    const fork = record.subAgents.find((s) => s.id === D2)
    expect(fork?.tokens).toEqual({ kind: 'measured', tokens: FORK_TOKENS })
  })

  it('gives each tool call the usage record that follows it, and conserves tokens', () => {
    const byCall = new Map(record.steps.map((s) => [s.callId, s]))
    expect(byCall.get('call-d1-1')?.tokenShare).toEqual({ kind: 'measured', tokens: tokens(2000, 300, 10000) })
    /* resp-d1-2 split over the spawn and the patch */
    expect(byCall.get('call-d1-2')?.tokenShare).toEqual({ kind: 'measured', tokens: tokens(500, 250, 6000) })
    expect(byCall.get('call-d1-3')?.tokenShare).toEqual({ kind: 'measured', tokens: tokens(500, 250, 6000) })
    expect(byCall.get('call-d1-6')?.tokenShare.kind).toBe('unmeasured')

    const check = assembler.tokenCheck()
    expect(check.holds).toBe(true)
    expect(check.runTokens).toEqual(tokens(8700, 1180, 83500))
    expect(check.nonStepTokens).toEqual(tokens(500 + 500 + 2200, 90 + 30 + 90, 13500 + 9000 + 4000))
    expect(record.run.tokensTotal).toBe(8700 + 1180 + 83500)
  })

  it('assembles a run that ended on a usage-limit hit', () => {
    expect(assembler.diagnostics.limitHits).toBe(1)
    expect(record.limitStops).toEqual({ stops: [{ sessionId: D1, at: codexAt('10:25:43.000'), kind: 'usage_limit' }], unknown: null })
    const last = record.steps.find((s) => s.callId === 'call-d1-6')
    expect(last?.endedAt).toBeNull()
    expect(assembler.diagnostics.unansweredCalls).toBe(1)
    expect(record.run.endedAt).toBe(codexAt('10:25:43.000'))
    expect(record.turns.at(-1)?.endedAt).toBe(codexAt('10:25:43.000'))
  })

  it('counts typed turns only, and the wait between them', () => {
    expect(record.turns.map((t) => t.previewText)).toEqual(['Add a retry to the fetch helper.', 'Run the full suite too.'])
    expect(record.turns[0]?.endedAt).toBe(codexAt('10:01:34.000'))
    expect(record.turns[0]?.assistantReplyText).toBe('Added a retry; the fetch tests pass.')
    expect(record.waits).toHaveLength(1)
    expect(record.waits[0]?.startedAt).toBe(codexAt('10:01:34.000'))
    expect(record.waits[0]?.endedAt).toBe(codexAt('10:25:00.200'))
    expect(record.run.title).toBe('Add a retry to the fetch helper.')
  })

  it('reads steps from Codex arguments', () => {
    expect(record.run.toolCounts).toEqual({ Read: 0, Command: 4, Edit: 1, Web: 0, Agent: 1, Other: 1 })
    const patch = record.steps.find((s) => s.callId === 'call-d1-3')
    expect(patch?.category).toBe('Edit')
    if (patch?.category === 'Edit') expect(patch.diffStats).toEqual({ added: 3, removed: 1 })
    expect(patch?.filesTouched).toEqual(['/home/dev/projects/example-app/src/fetch.ts'])
    const exec = record.steps.find((s) => s.callId === 'call-d1-1')
    expect(exec?.summary).toBe('rg -n fetch src')
    if (exec?.category === 'Command') expect(exec.command).toBe('rg -n fetch src\nsed -n 1,40p src/fetch.ts')
  })

  it('prices each model at its own rates', () => {
    const at = instant(codexAt('10:00:03.000'))
    const expected = [
      priceUsageAt('gpt-6.2-sol', ROOT_TOKENS, at),
      priceUsageAt('gpt-6.1-terra', FORK_TOKENS, at),
      priceUsageAt('gpt-6-luna', GUARDIAN_TOKENS, at),
    ].reduce((sum, p) => (p.kind === 'priced' ? sum + p.dollars : Number.NaN), 0)
    expect(dollarsOf(record)).toBeCloseTo(expected, 12)
    /* 5,000 × $2 + 990 × $10 + 62,500 × $0.10, per million */
    expect(record.run.rootSession.ownCostEstimate).toEqual(expect.objectContaining({ kind: 'priced' }))
    const root = record.run.rootSession.ownCostEstimate
    if (root.kind === 'priced') expect(root.dollars).toBeCloseTo(0.02615, 12)
    expect(record.run.models.map((m) => m.model)).toEqual(['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'])
  })

  it('gives the same figures in summary mode', async () => {
    const summary = (await codexRun('summary')).summarize([])
    expect(summary.stepCount).toBe(record.run.stepCount)
    expect(summary.tokensTotal).toBe(record.run.tokensTotal)
    expect(summary.activeDuration).toBe(record.run.activeDuration)
    expect(summary.totalWaitDuration).toBe(record.run.totalWaitDuration)
    expect(summary.subAgentCount).toBe(record.run.subAgentCount)
    expect(summary.costEstimate).toEqual(record.run.costEstimate)
  })

  it('refuses another runner’s events', async () => {
    const codex = await codexRun('summary', [])
    const line = '{"type":"user","timestamp":"2026-11-20T10:00:00.000Z","message":{"role":"user","content":"hi"}}'
    const outcome = parseClaudeLine(line, 1)
    if (outcome.kind !== 'record') throw new Error('fixture line did not parse')
    expect(() => {
      codex.addEvent(D1, outcome.event)
    }).toThrow(RunAssemblyError)
  })
})

/* ============================================================== agy ===== */

const AGY_ROOT = join(FIXTURES, 'agy')
const E1 = sessionId('00000000-0000-4000-8000-0000000000e1')
const E2 = sessionId('00000000-0000-4000-8000-0000000000e2')
const transcript = (id: string): AbsPath =>
  absPath(join(AGY_ROOT, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl'))

const ROWS: readonly AgySummaryRow[] = [
  { conversationId: E1, workspaceUris: ['file:///home/dev/projects/example-app'], parentConversationId: '', nestingDepth: 0, agentName: '' },
  { conversationId: E2, workspaceUris: ['file:///home/dev/projects/example-app'], parentConversationId: E1, nestingDepth: 1, agentName: 'research' },
]

const agyAt = (hms: string): number => Date.parse(`2026-12-02T${hms}Z`)

async function agyFile(id: SessionId): Promise<SessionFile> {
  const file = await agySessionFile(nodeFileAccess(), transcript(id), agySummariesById(ROWS), new Map(), sourceId('local'), instant(0))
  if (file === null) throw new Error(`no transcript for ${id}`)
  return file
}

async function agyRun(keep: 'summary' | 'full'): Promise<RunAssembler> {
  return assembleAgyRun(nodeFileAccess(), await agyFile(E1), [await agyFile(E2)], OPTIONS(keep))
}

/* five root calls (four responses and a checkpoint), two in the sub-agent */
const AGY_ROOT_TOKENS = tokens(2000 + 400 + 300 + 200 + 12000, 100 + 150 + 80 + 60 + 300, 10000 + 11000 + 11500 + 12500)
const AGY_SUB_TOKENS = tokens(800 + 100, 40 + 90, 3000 + 3800)

describe('assembleAgyRun', () => {
  let assembler: RunAssembler
  let record: RunRecord

  beforeAll(async () => {
    assembler = await agyRun('full')
    record = assembler.finish()
  })

  it('pairs each call with the result at its position', () => {
    const byCall = new Map(record.steps.map((s) => [s.callId, s]))
    expect(byCall.get(`${E1}:2:0`)?.endedAt).toBe(agyAt('09:00:04'))
    expect(byCall.get(`${E1}:2:1`)?.endedAt).toBe(agyAt('09:01:30'))
    expect(byCall.get(`${E1}:5:0`)?.isError).toBe(true)
    expect(byCall.get(`${E1}:7:0`)?.endedAt).toBe(agyAt('09:01:45'))
    expect(byCall.get(`${E2}:1:0`)?.endedAt).toBe(agyAt('09:00:12'))
  })

  it('leaves an interrupted turn’s calls open and counted, never paired with a later result', () => {
    const byCall = new Map(record.steps.map((s) => [s.callId, s]))
    /* the prompt at 09:20:00 closes call 7:1; the result at 09:20:01 is not its */
    expect(byCall.get(`${E1}:7:1`)?.endedAt).toBeNull()
    expect(byCall.get(`${E1}:7:1`)?.duration).toBeNull()
    /* the file ends with call 12:0 waiting */
    expect(byCall.get(`${E1}:12:0`)?.endedAt).toBeNull()
    expect(assembler.diagnostics.unjoinedCalls).toBe(2)
    expect(assembler.diagnostics.unansweredCalls).toBe(2)
    expect(assembler.diagnostics.orphanResults).toBe(1)
  })

  it('joins the sub-agent to its run by its row, and to its spawn by the id its result names', async () => {
    expect(agyRunOf(await agyFile(E1))).toBe(E1)
    expect(agyRunOf(await agyFile(E2))).toBe(E1)
    const spawn = record.steps.find((s) => s.callId === `${E1}:2:1`)
    expect(spawn?.category).toBe('Agent')
    const sub = record.subAgents[0]
    expect(sub?.id).toBe(E2)
    expect(sub?.agentType).toBe('research')
    expect(sub?.spawnStepId).toBe(spawn?.id)
    if (spawn?.category === 'Agent') expect(spawn.spawnedSessionId).toBe(E2)
    expect(record.run.subAgentCount).toBe(1)
  })

  it('counts one API call per PLANNER_RESPONSE, carries the model, and prices a CHECKPOINT as the primary model', () => {
    expect(record.run.rootSession.ownTokens).toEqual({ kind: 'measured', tokens: AGY_ROOT_TOKENS })
    expect(record.subAgents[0]?.tokens).toEqual({ kind: 'measured', tokens: AGY_SUB_TOKENS })
    expect(assembler.diagnostics.apiCalls).toBe(7)
    expect(record.run.rootSession.models).toEqual([{ model: 'gemini-4-argon-high', calls: 5 }])
    /* the sub-agent's first response names no model; it carries the head's, flash */
    expect(record.run.models).toEqual([
      { model: 'gemini-4-argon-high', calls: 5 },
      { model: 'gemini-3.8-flash-high', calls: 2 },
    ])
    expect(record.run.rootSession.primaryModel).toBe('gemini-4-argon-high')
    expect(record.run.rootSession.isCompactCount).toBe(1)
    expect(assembler.tokenCheck().holds).toBe(true)
  })

  it('prices a call made on 2 Dec 2026 at the rate that started on 1 Dec', () => {
    const on2Dec = priceUsageAt('gemini-4-argon-high', AGY_ROOT_TOKENS, instant(agyAt('09:00:03')))
    const on30Nov = priceUsageAt('gemini-4-argon-high', AGY_ROOT_TOKENS, instant(Date.parse('2026-11-30T09:00:03Z')))
    if (on2Dec.kind !== 'priced' || on30Nov.kind !== 'priced') throw new Error('argon is unpriced')
    /* 14,900 × $4 + 690 × $20 + 45,000 × $0.20, per million; the old rate gives half */
    expect(on2Dec.dollars).toBeCloseTo(0.0824, 12)
    expect(on30Nov.dollars).toBeCloseTo(0.0412, 12)
    const root = record.run.rootSession.ownCostEstimate
    expect(root.kind).toBe('priced')
    if (root.kind === 'priced') expect(root.dollars).toBeCloseTo(0.0824, 12)
    /* 900 × $0.75 + 130 × $3.75 + 6,800 × $0.075 for the flash sub-agent */
    expect(dollarsOf(record)).toBeCloseTo(0.0824 + 0.0016725, 12)
    const step = record.steps.find((s) => s.callId === `${E1}:2:0`)
    const call = priceUsageAt('gemini-4-argon-high', tokens(2000, 100, 10000), instant(agyAt('09:00:03')))
    if (call.kind !== 'priced') throw new Error('argon is unpriced')
    expect(step?.costShare).toEqual(expect.objectContaining({ kind: 'priced' }))
    if (step?.costShare.kind === 'priced') expect(step.costShare.dollars).toBeCloseTo(call.dollars / 2, 12)
  })

  it('counts typed turns and the wait between them', () => {
    expect(record.turns.map((t) => t.previewText)).toEqual([
      'Summarize the release notes and draft the changelog.',
      'Stop and use the 1.4 notes file instead.',
    ])
    expect(record.waits).toHaveLength(1)
    expect(record.waits[0]?.startedAt).toBe(agyAt('09:01:45'))
    expect(record.waits[0]?.endedAt).toBe(agyAt('09:20:00'))
    expect(record.run.startedAt).toBe(agyAt('09:00:00'))
    expect(record.run.endedAt).toBe(agyAt('09:20:10'))
  })

  it('reads steps from agy arguments', () => {
    expect(record.run.toolCounts).toEqual({ Read: 1, Command: 2, Edit: 2, Web: 1, Agent: 1, Other: 0 })
    const edit = record.steps.find((s) => s.callId === `${E1}:5:0`)
    if (edit?.category === 'Edit') expect(edit.diffStats).toEqual({ added: 4, removed: 1 })
    expect(edit?.filesTouched).toEqual(['/home/dev/projects/example-app/CHANGELOG.md'])
    expect(record.run.rootSession.cwd).toBe('/home/dev/projects/example-app')
  })

  it('gives the same figures in summary mode', async () => {
    const summary = (await agyRun('summary')).summarize([])
    expect(summary.stepCount).toBe(record.run.stepCount)
    expect(summary.tokensTotal).toBe(record.run.tokensTotal)
    expect(summary.activeDuration).toBe(record.run.activeDuration)
    expect(summary.costEstimate).toEqual(record.run.costEstimate)
  })
})

describe('limit stops in an agy run', () => {
  it('reads as unknown, since its logs do not state one', async () => {
    expect((await agyRun('full')).finish().limitStops).toEqual({ stops: [], unknown: 'Antigravity logs do not state limit stops' })
  })
})

describe('an agy session whose head found no model', () => {
  const ID = sessionId('00000000-0000-4000-8000-0000000000e3')
  const line = (i: number, model: string | null): string =>
    JSON.stringify({
      step_index: i,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: `2026-11-20T10:00:${String(10 + i).padStart(2, '0')}Z`,
      input_tokens: 100,
      output_tokens: 10,
      cache_read_tokens: 1000,
      ...(model === null ? {} : { model }),
    })

  function run(lines: readonly string[]): RunRecord {
    const row: AgySummaryRow = { conversationId: ID, workspaceUris: [], parentConversationId: '', nestingDepth: 0, agentName: '' }
    const session: SessionFile = {
      /* a head that read no lines, as one does when its first model is past line 50 */
      head: readAgyHead(row, [], ID),
      file: {
        path: absPath('/home/dev/agy/brain/x/transcript_full.jsonl'),
        sourceId: sourceId('local'),
        runner: 'agy',
        sizeBytes: 0,
        mtimeMs: instant(0),
        byteOffset: 0,
        isSubAgentFile: false,
        cwds: [],
        hasUnreadCwd: false,
        metaBytes: 0,
        metaMtimeMs: null,
        metaDigest: null,
        copyDigest: null,
        scanDigest: null,
        malformedLineCount: 0,
        unknownEventCount: 0,
        cachedAt: instant(0),
      },
    }
    expect(session.head.model.kind).toBe('absent')
    const assembler = new RunAssembler(session, OPTIONS('full'))
    lines.forEach((text, i) => {
      const outcome = parseAgyLine(text, i + 1)
      if (outcome.kind === 'record') assembler.addAgyEvent(ID, outcome.event)
    })
    assembler.endFile(ID)
    return assembler.finish()
  }

  it('prices a response before the first named model as the session’s primary model', () => {
    const record = run([line(0, null), line(1, 'gemini-3.8-flash-high'), line(2, null)])
    expect(record.run.models).toEqual([{ model: 'gemini-3.8-flash-high', calls: 3 }])
    expect(record.run.costEstimate.kind).toBe('priced')
  })

  it('leaves a session that names no model unpriced, not unknown', () => {
    const record = run([line(0, null), line(1, null)])
    expect(record.run.models).toEqual([{ model: 'unpriced', calls: 2 }])
    expect(record.run.costEstimate.kind).toBe('unpriced')
  })
})

describe('codex and agy run fixtures', () => {
  const listFiles = (dir: string): readonly string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? listFiles(join(dir, e.name)) : [join(dir, e.name)],
    )

  it.each([...listFiles(join(FIXTURES, 'codex')), ...listFiles(join(FIXTURES, 'agy')), join(HERE, 'codex-agy.test.ts')])(
    '%s carries no real name, path or id',
    (file) => {
      expect(leaksIn(readFileSync(file, 'utf8'), { username: userInfo().username, home: homedir() })).toEqual([])
    },
  )
})
