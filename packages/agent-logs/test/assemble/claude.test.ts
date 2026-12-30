import { readFileSync, readdirSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import type { RunAssemblerOptions, SessionFile } from '../../src/assemble/index.js'
import {
  assembleClaudeRun,
  claudeSessionFile,
  groupByHour,
  packLanes,
  RunAssembler,
  splitIdle,
} from '../../src/assemble/index.js'
import { claudeLogPathOf, readClaudeHead } from '../../src/claude-head.js'
import { RunAssemblyError } from '../../src/errors.js'
import { parseClaudeLine } from '../../src/events/claude.js'
import type { FileAccess } from '../../src/file-access.js'
import { readLines } from '../../src/file-access.js'
import { nodeFileAccess } from '../../src/node/file-access-node.js'
import type { TokenSums } from '../../src/pricing.js'
import { absPath, instant, mins, projectId, sessionId, sourceId } from '../../src/primitives.js'
import { isClaudeTypedTurnEvent, isTypedTurn } from '../../src/step-rules.js'
import type { Step } from '../../src/types/step.js'
import { leaksIn } from '../leaks.js'

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'runs', 'claude')
const ROOT = absPath(FIXTURES)
const SLUG = '-home-dev-projects-example-app'
const SID = '00000000-0000-4000-8000-000000000101'
const ROOT_REL = `${SLUG}/${SID}.jsonl`
const SUB_REL = (id: string): string => `${SLUG}/${SID}/subagents/agent-${id}.jsonl`
const SUBS = ['a0000000000000101', 'a0000000000000102', 'a0000000000000103']

const at = (hms: string): number => Date.parse(`2026-11-20T${hms}.000Z`)
const secs = (n: number): number => n * 1000

const OPTIONS = (keep: 'summary' | 'full'): RunAssemblerOptions => ({
  sourceId: sourceId('claude-local'),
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

async function sessionFile(files: FileAccess, rel: string): Promise<SessionFile> {
  const file = await claudeSessionFile(files, ROOT, rel, sourceId('claude-local'), instant(0))
  if (file === null) throw new Error(`no session file at ${rel}`)
  return file
}

async function load(): Promise<{ readonly root: SessionFile; readonly subs: readonly SessionFile[] }> {
  const files = nodeFileAccess()
  const root = await sessionFile(files, ROOT_REL)
  const subs = await Promise.all(SUBS.map((id) => sessionFile(files, SUB_REL(id))))
  return { root, subs }
}

async function feed(assembler: RunAssembler, session: SessionFile): Promise<void> {
  let n = 0
  for await (const chunk of readLines(nodeFileAccess(), session.file.path, 0)) {
    for (const line of chunk.lines) {
      n += 1
      const outcome = parseClaudeLine(line, n)
      if (outcome.kind === 'record') assembler.addEvent(session.head.sessionId, outcome.event)
    }
  }
}

const sum = (a: TokenSums, b: TokenSums): TokenSums => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWrite5mTokens: a.cacheWrite5mTokens + b.cacheWrite5mTokens,
  cacheWrite1hTokens: a.cacheWrite1hTokens + b.cacheWrite1hTokens,
})
const ZERO: TokenSums = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 }
const sharesOf = (steps: readonly Step[]): TokenSums =>
  steps.reduce((acc, s) => (s.tokenShare.kind === 'measured' ? sum(acc, s.tokenShare.tokens) : acc), ZERO)

/** Every call of the fixture, deduplicated by hand: root (opus), then the three sub-agents (haiku). */
const RUN_TOKENS: TokenSums = {
  inputTokens: 16 + 16 + 4 + 6,
  outputTokens: 164 + 57 + 16 + 46,
  cacheReadTokens: 11_500 + 2_120 + 610 + 820,
  cacheWrite5mTokens: 7,
  cacheWrite1hTokens: 200,
}

describe('assembleClaudeRun on a multi-step run with three sub-agents', async () => {
  const { root, subs } = await load()
  const assembler = await assembleClaudeRun(nodeFileAccess(), root, subs, OPTIONS('full'))
  const record = assembler.finish()
  const { run } = record

  it('names the run after its runner and root session', () => {
    expect(run.id).toBe(`claude_code:${SID}`)
    expect(run.title).toBe('Add a login form to the example app.')
    expect(run.startedAt).toBe(at('09:00:00'))
    expect(run.endedAt).toBe(at('09:41:02'))
    expect(run.wallDuration).toBe(secs(2462))
  })

  it('keeps one call per message id, taking the largest figure of each column', () => {
    expect(assembler.diagnostics).toEqual({
      duplicateToolCalls: 0,
      repeatedResults: 0,
      orphanResults: 0,
      unansweredCalls: 0,
      limitHits: 0,
      copiedHistoryLines: 0,
      unjoinedCalls: 0,
      apiCalls: 16,
      records: 21,
    })
    expect(run.tokens).toEqual({ kind: 'measured', tokens: RUN_TOKENS })
    expect(run.tokensTotal).toBe(15_582)
  })

  it('dedupes the four-record call to one call and splits it over its three steps', () => {
    const callA = record.steps.filter((s) => s.apiCallId === 'msg_A')
    expect(callA.map((s) => s.callId)).toEqual(['toolu_A1', 'toolu_A2', 'toolu_A3'])
    expect(sharesOf(callA)).toEqual({
      inputTokens: 3,
      outputTokens: 60,
      cacheReadTokens: 1000,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 200,
    })
    expect(callA[0]?.tokenShare).toEqual({
      kind: 'measured',
      tokens: { inputTokens: 1, outputTokens: 20, cacheReadTokens: 334, cacheWrite5mTokens: 0, cacheWrite1hTokens: 67 },
    })
  })

  it('conserves tokens: step shares plus non-step calls equal the run', () => {
    const check = assembler.tokenCheck()
    expect(check.holds).toBe(true)
    expect(check.runTokens).toEqual(RUN_TOKENS)
    expect(sum(sharesOf(record.steps), check.nonStepTokens)).toEqual(RUN_TOKENS)
    expect(check.stepTokens).toEqual(sharesOf(record.steps))
  })

  it('prices the run per model at each call time', () => {
    expect(run.costEstimate.kind).toBe('priced')
    if (run.costEstimate.kind === 'priced') expect(run.costEstimate.dollars).toBeCloseTo(0.01294975, 10)
    expect(run.primaryModel).toBe('claude-opus-5')
    expect(run.models).toEqual([
      { model: 'claude-opus-5', calls: 8 },
      { model: 'claude-haiku-4-5', calls: 8 },
    ])
  })

  it('joins every tool call to its result, in time order across the run', () => {
    expect(run.stepCount).toBe(13)
    expect(record.steps.map((s) => s.callId)).toEqual([
      'toolu_A1', 'toolu_A2', 'toolu_A3', 'toolu_B1', 'toolu_B2', 'toolu_Y1', 'toolu_S1',
      'toolu_S2', 'toolu_X1', 'toolu_S3', 'toolu_C1', 'toolu_C2', 'toolu_F1',
    ])
    expect(record.steps.map((s) => s.sequenceIndex)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])
    expect(run.toolCounts).toEqual({ Read: 6, Command: 1, Edit: 2, Web: 0, Agent: 3, Other: 1 })
    expect(record.steps.every((s) => s.endedAt !== null)).toBe(true)
    expect(run.filesTouched).toEqual([
      '/home/dev/projects/example-app/src/app.ts',
      '/home/dev/projects/example-app/src/form.ts',
      '/home/dev/projects/example-app/test/form.test.ts',
    ])
  })

  it('reads each category’s own fields', () => {
    const byCall = new Map(record.steps.map((s) => [s.callId, s]))
    expect(byCall.get('toolu_F1')).toMatchObject({
      category: 'Command',
      command: 'npm test\n# then report',
      summary: 'npm test',
      isError: true,
      duration: secs(27),
    })
    expect(byCall.get('toolu_C1')).toMatchObject({ category: 'Edit', diffStats: { added: 2, removed: 1 } })
    expect(byCall.get('toolu_Y1')).toMatchObject({ category: 'Edit', diffStats: { added: 3, removed: 0 } })
    expect(byCall.get('toolu_C2')).toMatchObject({ category: 'Other', rawToolName: 'mcp__tracker__create_issue' })
    expect(byCall.get('toolu_B1')).toMatchObject({ category: 'Agent', spawnedSessionId: 'agent-a0000000000000101' })
    expect(byCall.get('toolu_B2')).toMatchObject({ category: 'Agent', spawnedSessionId: 'agent-a0000000000000102' })
    expect(byCall.get('toolu_S2')).toMatchObject({ category: 'Agent', spawnedSessionId: 'agent-a0000000000000103' })
  })

  it('counts only typed prompts as turns', () => {
    expect(record.turns.map((t) => [t.index, t.startedAt, t.endedAt, t.previewText, t.assistantReplyText])).toEqual([
      [1, at('09:00:00'), at('09:10:05'), 'Add a login form to the example app.', 'Noted.'],
      [2, at('09:40:00'), at('09:40:36'), 'Now run the tests.', 'Tests fail; fixing.'],
      [3, at('09:41:00'), at('09:41:02'), 'Stop there.', 'Stopped.'],
    ])
  })

  it('makes no wait for a task notification or a compact summary', () => {
    expect(record.waits.map((w) => [w.turnId, w.startedAt, w.endedAt, w.duration])).toEqual([
      [record.turns[1]?.id, at('09:10:05'), at('09:40:00'), secs(1795)],
      [record.turns[2]?.id, at('09:40:36'), at('09:41:00'), secs(24)],
    ])
    expect(run.waitCount).toBe(2)
    expect(run.totalWaitDuration).toBe(secs(1819))
    expect(record.waits[0]?.id).toBe(`claude_code:${SID}:wait:2`)
  })

  it('squeezes the long wait into an idle gap and leaves it out of active time', () => {
    expect(record.idleGaps).toEqual([
      {
        id: `claude_code:${SID}:idle:1`,
        runId: `claude_code:${SID}`,
        startedAt: at('09:10:05'),
        endedAt: at('09:40:00'),
        duration: secs(1795),
        includesWait: true,
      },
    ])
    /* 605 s + 62 s of busy segments, less the 24 s wait inside the second */
    expect(run.activeDuration).toBe(secs(643))
  })

  it('joins sub-agents by agent id, by nearest spawn, and at depth 2', () => {
    expect(
      record.subAgents.map((s) => [s.id, s.parentSessionId, s.spawnStepId, s.agentType, s.depth, s.stepCount, s.blocking, s.lane]),
    ).toEqual([
      ['agent-a0000000000000101', SID, `${SID}:toolu_B1`, 'Explore', 1, 3, true, -1],
      ['agent-a0000000000000102', SID, `${SID}:toolu_B2`, 'general-purpose', 1, 1, true, 1],
      ['agent-a0000000000000103', 'agent-a0000000000000101', 'agent-a0000000000000101:toolu_S2', 'Explore', 2, 1, false, -2],
    ])
    expect(record.subAgents.map((s) => [s.startedAt, s.endedAt])).toEqual([
      [at('09:00:12'), at('09:03:00')],
      [at('09:00:12'), at('09:04:00')],
      [at('09:00:30'), at('09:01:59')],
    ])
    expect(run.subAgentCount).toBe(3)
  })

  it('gives each sub-agent its own tokens, which add up with the root’s to the run', () => {
    const subTokens = record.subAgents.map((s) => (s.tokens.kind === 'measured' ? s.tokens.tokens : ZERO))
    const rootTokens = run.rootSession.ownTokens.kind === 'measured' ? run.rootSession.ownTokens.tokens : ZERO
    expect(subTokens.reduce(sum, rootTokens)).toEqual(RUN_TOKENS)
  })

  it('groups the sub-agents by the hour they started in', () => {
    expect(record.subAgentGroups).toEqual([
      {
        bucketStart: at('09:00:00'),
        startedAt: at('09:00:12'),
        endedAt: at('09:04:00'),
        subAgentCount: 3,
        stepCount: 5,
        subAgentIds: ['agent-a0000000000000101', 'agent-a0000000000000102', 'agent-a0000000000000103'],
      },
    ])
  })

  it('fills the root session from its records', () => {
    expect(run.rootSession).toMatchObject({
      id: SID,
      parentSessionId: null,
      cwd: '/home/dev/projects/example-app',
      isCompactCount: 1,
      syntheticRowCount: 1,
      entrypoint: 'cli',
      primaryModel: 'claude-opus-5',
    })
  })

  it('joins a sub-agent file whether it arrives before or after its spawn step', async () => {
    const before = new RunAssembler(root, OPTIONS('full'))
    for (const sub of subs) before.addSession(sub)
    for (const sub of subs) await feed(before, sub)
    await feed(before, root)

    const after = new RunAssembler(root, OPTIONS('full'))
    await feed(after, root)
    for (const sub of subs) {
      after.addSession(sub)
      await feed(after, sub)
    }

    expect(before.finish()).toEqual(record)
    expect(after.finish()).toEqual(record)
  })

  it('in summary mode gives the same totals and refuses a full record', async () => {
    const summary = await assembleClaudeRun(nodeFileAccess(), root, subs, OPTIONS('summary'))
    expect(() => summary.finish()).toThrow(RunAssemblyError)
    const entry = summary.summarize(summary.fingerprints())
    expect(entry).toMatchObject({
      runId: run.id,
      title: run.title,
      stepCount: 13,
      turnCount: 3,
      waitCount: 2,
      subAgentCount: 3,
      totalWaitDuration: run.totalWaitDuration,
      activeDuration: run.activeDuration,
      tokensTotal: run.tokensTotal,
      toolCounts: run.toolCounts,
      filesTouched: run.filesTouched,
      models: run.models,
    })
    expect(entry.costEstimate).toEqual(run.costEstimate)
    expect(entry.fileFingerprints).toHaveLength(4)
    expect(entry.toolsUsed).toEqual(['Agent', 'Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write', 'mcp__tracker__create_issue'])
    expect(summary.tokenCheck().holds).toBe(true)
  })

  it('refuses a sub-agent as root, a session from another run, and an unknown session', () => {
    const sub = subs[0]
    if (sub === undefined) throw new Error('fixture lost a sub-agent')
    expect(() => new RunAssembler(sub, OPTIONS('full'))).toThrow(RunAssemblyError)
    const other = new RunAssembler(root, OPTIONS('full'))
    expect(() => { other.addSession(root); }).toThrow(RunAssemblyError)
    expect(() => { other.addSession({
        ...sub,
        head: {
          ...sub.head,
          lineage: { ...sub.head.lineage, root: { kind: 'read', value: sessionId('00000000-0000-4000-8000-000000000999') } } as typeof sub.head.lineage,
        },
      }); },
    ).toThrow(RunAssemblyError)
    const event = parseClaudeLine('{"type":"user","timestamp":"2026-11-20T09:00:00.000Z","message":{"role":"user","content":"x"}}', 1)
    if (event.kind !== 'record') throw new Error('fixture line did not parse')
    expect(() => { other.addEvent(sessionId('agent-a0000000000000999'), event.event); }).toThrow(RunAssemblyError)
  })
})

describe('a run that one prompt keeps alive', () => {
  const SID2 = '00000000-0000-4000-8000-000000000202'
  const line = (o: Record<string, unknown>): string =>
    JSON.stringify({ sessionId: SID2, cwd: '/home/dev/projects/example-app', isSidechain: false, ...o })
  const said = (t: string, id: string, content: string): string =>
    line({
      type: 'assistant',
      timestamp: `2026-11-21T${t}.000Z`,
      uuid: `00000000-0000-4000-9000-${id}`,
      message: { id: `msg_${id}`, model: 'claude-opus-5', role: 'assistant', content: [{ type: 'text', text: content }], usage: { input_tokens: 1, output_tokens: 1 } },
    })
  const lines = [
    line({ type: 'user', timestamp: '2026-11-21T08:00:00.000Z', uuid: '00000000-0000-4000-9000-000000000001', message: { role: 'user', content: 'Watch the queue.' } }),
    said('08:01:00', '000000000002', 'Watching.'),
    line({ type: 'user', timestamp: '2026-11-21T11:00:00.000Z', uuid: '00000000-0000-4000-9000-000000000003', message: { role: 'user', content: '<task-notification>done</task-notification>' } }),
    said('11:00:05', '000000000004', 'Handled.'),
  ]

  it('leaves the hours between notifications idle rather than inside its one turn', () => {
    const rel = `${SLUG}/${SID2}.jsonl`
    const at = claudeLogPathOf(rel)
    if (at === null) throw new Error('fixture path did not parse')
    const head = readClaudeHead(lines, at)
    const assembler = new RunAssembler(
      {
        head,
        file: {
          path: absPath(`/home/dev/.claude/projects/${rel}`),
          sourceId: sourceId('claude-local'),
          runner: 'claude_code',
          sizeBytes: 1,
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
      },
      OPTIONS('full'),
    )
    lines.forEach((l, i) => {
      const outcome = parseClaudeLine(l, i + 1)
      if (outcome.kind === 'record') assembler.addEvent(head.sessionId, outcome.event)
    })
    const record = assembler.finish()
    expect(record.turns).toHaveLength(1)
    expect(record.waits).toEqual([])
    expect(record.idleGaps.map((g) => [g.startedAt, g.endedAt, g.includesWait])).toEqual([
      [Date.parse('2026-11-21T08:01:00.000Z'), Date.parse('2026-11-21T11:00:05.000Z'), false],
    ])
    expect(record.run.activeDuration).toBe(secs(60))
  })
})

describe('the typed-turn rule reads parsed events as it reads raw records', () => {
  const lines = readFileSync(join(FIXTURES, ROOT_REL), 'utf8').split('\n').filter((l) => l.length > 0)
  it.each(lines.map((line, i) => [i + 1, line] as const))('line %i', (n, line) => {
    const outcome = parseClaudeLine(line, n)
    if (outcome.kind !== 'record' || outcome.event.kind !== 'user') return
    expect(isClaudeTypedTurnEvent(outcome.event)).toBe(isTypedTurn('claude_code', JSON.parse(line)))
  })
})

describe('time-axis helpers', () => {
  it('splits idle at gaps longer than the threshold and pins the ends to the run', () => {
    const split = splitIdle(
      [
        { start: 100, end: 200 },
        { start: 250, end: 300 },
        { start: 2_000_000, end: 2_000_100 },
      ],
      0,
      3_000_000,
      mins(10),
    )
    expect(split.segments).toEqual([
      { start: 0, end: 300 },
      { start: 2_000_000, end: 3_000_000 },
    ])
    expect(split.idle).toEqual([{ start: 300, end: 2_000_000 }])
  })

  it('treats a run with no spans as one busy segment', () => {
    expect(splitIdle([], 10, 20, mins(10))).toEqual({ segments: [{ start: 10, end: 20 }], idle: [] })
  })

  it('packs lanes above and below, reusing a lane free for two minutes', () => {
    const m = 60_000
    expect(
      packLanes([
        { start: 0, end: 5 * m },
        { start: 1 * m, end: 2 * m },
        { start: 2 * m, end: 3 * m },
        { start: 5 * m, end: 6 * m },
        { start: 8 * m, end: 9 * m },
      ]),
    ).toEqual([-1, 1, -2, 1, -1])
  })

  it('buckets sub-agents by hour', () => {
    const h = 3_600_000
    const groups = groupByHour([
      { id: sessionId('agent-b'), startedAt: instant(h + 10), endedAt: instant(h + 20), stepCount: 2 },
      { id: sessionId('agent-a'), startedAt: instant(10), endedAt: instant(h + 5), stepCount: 1 },
      { id: sessionId('agent-c'), startedAt: instant(h + 30), endedAt: instant(2 * h), stepCount: 4 },
    ])
    expect(groups.map((g) => [g.bucketStart, g.subAgentCount, g.stepCount, g.startedAt, g.endedAt, g.subAgentIds])).toEqual([
      [0, 1, 1, 10, h + 5, ['agent-a']],
      [h, 2, 6, h + 10, 2 * h, ['agent-b', 'agent-c']],
    ])
  })
})

describe('the run fixtures carry nothing of a real machine or session', () => {
  const walk = (dir: string): readonly string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
    )
  const files = walk(join(FIXTURES, '..'))

  it('has fixture files to check', () => {
    expect(files.length).toBeGreaterThanOrEqual(7)
  })

  it.each(files.map((f) => [relative(FIXTURES, f), f] as const))('%s', (_name, file) => {
    expect(leaksIn(readFileSync(file, 'utf8'), { username: userInfo().username, home: homedir() })).toEqual([])
  })
})

describe('limit stops in a Claude Code run', () => {
  const errorLine = (time: string, more: Record<string, unknown>): string =>
    JSON.stringify({
      type: 'assistant',
      uuid: `00000000-0000-4000-8000-${time.replaceAll(':', '').padStart(12, '0')}`,
      sessionId: SID,
      timestamp: `2026-11-20T${time}.000Z`,
      isApiErrorMessage: true,
      message: { id: `made-up-${time}`, type: 'message', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'made-up words about a limit' }] },
      ...more,
    })
  async function limitsWith(lines: readonly string[]) {
    const { root } = await load()
    const assembler = new RunAssembler(root, OPTIONS('full'))
    await feed(assembler, root)
    for (const [i, line] of lines.entries()) {
      const outcome = parseClaudeLine(line, 1000 + i)
      if (outcome.kind !== 'record') throw new Error('the made-up line did not parse')
      assembler.addEvent(root.head.sessionId, outcome.event)
    }
    return assembler.finish().limitStops
  }

  it('takes an API error marked rate_limit, and no other kind', async () => {
    expect(await limitsWith([errorLine('09:41:03', { error: 'rate_limit' }), errorLine('09:41:04', { error: 'server_error' })])).toEqual({
      stops: [{ sessionId: sessionId(SID), at: at('09:41:03'), kind: 'rate_limit' }],
      unknown: null,
    })
  })

  it('has none, and knows it, when the log holds no API error', async () => {
    expect(await limitsWith([])).toEqual({ stops: [], unknown: null })
  })

  it('reads as unknown when an API error gives no kind, whatever its words say', async () => {
    expect(await limitsWith([errorLine('09:41:03', {})])).toEqual({ stops: [], unknown: 'The log holds an API error with no reason' })
  })
})
