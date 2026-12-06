import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  EventTally,
  absPath,
  parseClaudeLine,
  parseCodexLine,
  runnerOfFile,
} from '../../src/index.js'

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures')

const linesOf = (filePath: string): readonly string[] => {
  const raw = readFileSync(filePath, 'utf8').split('\n')
  return raw.at(-1) === '' ? raw.slice(0, -1) : raw
}

const walkJsonl = (dir: string): readonly string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return walkJsonl(full)
    return entry.isFile() && entry.name.endsWith('.jsonl') ? [full] : []
  })

describe('parseClaudeLine', () => {
  it('parses every line of fixtures/events/claude-events.jsonl and counts unknown/malformed', () => {
    const lines = linesOf(join(FIXTURES, 'events', 'claude-events.jsonl'))
    const tally = new EventTally()
    const outcomes = lines.map((line, idx) => parseClaudeLine(line, idx + 1, tally))

    expect(outcomes[0]).toMatchObject({
      kind: 'record',
      event: { kind: 'other', type: 'last-prompt', title: 'Add event parser tests' },
    })
    expect(outcomes[1]).toMatchObject({
      kind: 'record',
      event: {
        kind: 'user',
        text: 'Check the parser module.',
        isMeta: false,
        isCompactSummary: false,
        isToolResultOnly: false,
      },
    })
    expect(outcomes[2]).toMatchObject({
      kind: 'record',
      event: {
        kind: 'assistant',
        model: 'claude-opus-5-5',
        isSynthetic: false,
        usage: {
          inputTokens: 10,
          outputTokens: 55,
          cacheReadTokens: 1200,
          cacheWrite5mTokens: 200,
          cacheWrite1hTokens: 100,
        },
        assistantRecord: {
          callId: 'msg_000000000000000000000010',
          model: 'claude-opus-5-5',
        },
      },
    })
    if (outcomes[2]?.kind === 'record' && outcomes[2].event.kind === 'assistant') {
      expect(outcomes[2].event.content).toEqual([
        { kind: 'thinking', thinking: 'Plan the read.' },
        { kind: 'text', text: 'Reading the file.' },
        {
          kind: 'tool_use',
          id: 'toolu_000000000000000000000001',
          name: 'Read',
          input: { file_path: '/home/dev/projects/example-app/src/index.ts' },
          serverToolUse: false,
        },
        {
          kind: 'tool_use',
          id: 'toolu_000000000000000000000002',
          name: 'WebSearch',
          input: { query: 'example' },
          serverToolUse: true,
        },
      ])
    }
    expect(outcomes[3]).toMatchObject({
      kind: 'record',
      event: {
        kind: 'user',
        isToolResultOnly: true,
        toolUseResultAgentId: 'a0000000000000001',
        blocks: [
          {
            kind: 'tool_result',
            toolUseId: 'toolu_000000000000000000000001',
            isError: false,
            contentText: 'export const ok = true',
          },
        ],
      },
    })
    expect(outcomes[4]).toMatchObject({
      kind: 'record',
      event: { kind: 'system', subtype: 'compact_boundary', durationMs: 420 },
    })
    expect(outcomes[5]).toMatchObject({
      kind: 'record',
      event: { kind: 'user', isMeta: true, originKind: 'harness', promptSource: 'system' },
    })
    expect(outcomes[6]).toEqual({ kind: 'unknown', type: 'comet-trail' })
    expect(outcomes[7]?.kind).toBe('malformed')

    expect(tally.snapshot()).toEqual({
      lines: 8,
      records: 6,
      blanks: 0,
      malformedLines: 1,
      unknownTypes: new Map([['comet-trail', 1]]),
      unknownKeys: new Map(),
    })
  })

  it('parses all existing Claude transcript and head fixtures without throwing', () => {
    const files = [
      ...walkJsonl(join(FIXTURES, 'transcript')),
      ...walkJsonl(join(FIXTURES, 'head', 'claude-projects')),
    ]
    expect(files.length).toBeGreaterThan(5)

    const tally = new EventTally()
    for (const file of files) {
      for (const [idx, line] of linesOf(file).entries()) {
        const outcome = parseClaudeLine(line, idx + 1, tally)
        expect(['record', 'unknown', 'malformed', 'blank']).toContain(outcome.kind)
      }
    }
    const snap = tally.snapshot()
    expect(snap.malformedLines).toBe(1)
    expect(snap.unknownTypes).toEqual(new Map([['comet-trail', 1]]))
  })

  it('handles blank lines, non-objects, missing types, invalid known shapes, and unknown keys', () => {
    const tally = new EventTally()

    expect(parseClaudeLine('   ', 1, tally)).toEqual({ kind: 'blank' })
    expect(parseClaudeLine('[]', 2, tally).kind).toBe('malformed')
    expect(parseClaudeLine('{"sessionId":"s1"}', 3, tally).kind).toBe('malformed')
    expect(parseClaudeLine('{"type":"assistant","message":123}', 4, tally).kind).toBe('malformed')

    const withExtra = parseClaudeLine(
      JSON.stringify({
        type: 'assistant',
        futureField: 42,
        message: { id: 'm1', model: 'claude-opus-5-5', content: [] },
      }),
      5,
      tally,
    )
    expect(withExtra.kind).toBe('record')

    const snap = tally.snapshot()
    expect(snap.blanks).toBe(1)
    expect(snap.malformedLines).toBe(3)
    expect(snap.records).toBe(1)
    expect(snap.unknownKeys).toEqual(new Map([['assistant.futureField', 1]]))
  })
})

describe('parseCodexLine', () => {
  it('parses every line of fixtures/events/codex-events.jsonl and counts unknown/malformed', () => {
    const lines = linesOf(join(FIXTURES, 'events', 'codex-events.jsonl'))
    const tally = new EventTally()
    const outcomes = lines.map((line, idx) => parseCodexLine(line, idx + 1, tally))

    expect(outcomes[0]).toMatchObject({
      kind: 'record',
      event: {
        kind: 'session_meta',
        id: '00000000-0000-4000-8000-0000000000d1',
        sessionId: '00000000-0000-4000-8000-0000000000d1',
        cliVersion: '0.156.0',
        isSubAgent: false,
      },
    })
    expect(outcomes[1]).toMatchObject({
      kind: 'record',
      event: { kind: 'turn_context', model: 'gpt-5.5-codex', turnId: 'turn-1' },
    })
    expect(outcomes[2]).toMatchObject({ kind: 'record', event: { kind: 'task_started' } })
    expect(outcomes[3]).toMatchObject({
      kind: 'record',
      event: { kind: 'response_message', role: 'user', text: 'Run the unit tests.' },
    })
    expect(outcomes[4]).toMatchObject({
      kind: 'record',
      event: {
        kind: 'tool_call',
        payloadType: 'function_call',
        callId: 'call-1',
        name: 'exec_command',
      },
    })
    expect(outcomes[5]).toMatchObject({
      kind: 'record',
      event: {
        kind: 'tool_output',
        payloadType: 'function_call_output',
        callId: 'call-1',
        output: 'ok',
        isError: false,
      },
    })
    expect(outcomes[6]).toMatchObject({
      kind: 'record',
      event: { kind: 'item_completed', turnId: 'turn-1' },
    })
    // Keeps raw inputTokens (1200) without subtracting cachedInputTokens (800) — the subtraction lives in the usage reader.
    expect(outcomes[7]).toMatchObject({
      kind: 'record',
      event: {
        kind: 'token_usage_record',
        responseId: 'resp-1',
        usage: {
          inputTokens: 1200,
          cachedInputTokens: 800,
          outputTokens: 90,
          reasoningOutputTokens: 20,
          totalTokens: 1290,
        },
      },
    })
    expect(outcomes[8]).toMatchObject({
      kind: 'record',
      event: {
        kind: 'token_count',
        limitId: 'codex',
        rateLimits: {
          primary: { used_percent: 20, window_minutes: 300, resets_at: 1795194000 },
          secondary: { used_percent: 35, window_minutes: 10080, resets_at: 1795780800 },
        },
      },
    })
    expect(outcomes[9]).toMatchObject({
      kind: 'record',
      event: {
        kind: 'task_complete',
        turnId: 'turn-1',
        lastAgentMessage: 'Tests passed.',
        limitExceeded: false,
      },
    })
    expect(outcomes[10]).toEqual({ kind: 'unknown', type: 'aurora_event' })
    expect(outcomes[11]).toEqual({ kind: 'unknown', type: 'event_msg/star_chart' })
    expect(outcomes[12]).toEqual({ kind: 'unknown', type: 'response_item/comet_call' })
    expect(outcomes[13]?.kind).toBe('malformed')

    expect(tally.snapshot()).toEqual({
      lines: 14,
      records: 10,
      blanks: 0,
      malformedLines: 1,
      unknownTypes: new Map([
        ['aurora_event', 1],
        ['event_msg/star_chart', 1],
        ['response_item/comet_call', 1],
      ]),
      unknownKeys: new Map(),
    })
  })

  it('parses fork, guardian sub-agent, all Codex call kinds, and token_usage_record fixtures', () => {
    const forkLines = linesOf(join(FIXTURES, 'codex', 'fork-and-calls.jsonl'))
    const forkEvents = forkLines.map((l, i) => parseCodexLine(l, i + 1))
    expect(forkEvents.every((o) => o.kind === 'record')).toBe(true)

    expect(forkEvents[0]).toMatchObject({
      kind: 'record',
      event: {
        kind: 'session_meta',
        id: '00000000-0000-4000-8000-0000000000c2',
        sessionId: '00000000-0000-4000-8000-0000000000c1',
        parentThreadId: '00000000-0000-4000-8000-0000000000c1',
        forkedFromId: '00000000-0000-4000-8000-0000000000c1',
        agentRole: 'explorer',
        agentDepth: 1,
        isSubAgent: true,
      },
    })
    // Line 2 is the repeated parent session_meta in a forked rollout.
    expect(forkEvents[1]).toMatchObject({
      kind: 'record',
      event: {
        kind: 'session_meta',
        id: '00000000-0000-4000-8000-0000000000c1',
        isSubAgent: false,
      },
    })
    // Each call kind joins by call_id or falls back to id (web_search_call).
    expect(forkEvents[5]).toMatchObject({
      kind: 'record',
      event: { kind: 'tool_call', payloadType: 'function_call', callId: 'call-fn-1' },
    })
    expect(forkEvents[7]).toMatchObject({
      kind: 'record',
      event: { kind: 'tool_call', payloadType: 'custom_tool_call', callId: 'call-custom-1' },
    })
    expect(forkEvents[9]).toMatchObject({
      kind: 'record',
      event: {
        kind: 'tool_call',
        payloadType: 'mcp_tool_call',
        callId: 'call-mcp-1',
        server: 'docs',
      },
    })
    expect(forkEvents[11]).toMatchObject({
      kind: 'record',
      event: { kind: 'tool_call', payloadType: 'web_search_call', callId: 'ws-0001', id: 'ws-0001' },
    })

    const guardianLines = linesOf(join(FIXTURES, 'codex', 'subagent-guardian.jsonl'))
    const guardianEvents = guardianLines.map((l, i) => parseCodexLine(l, i + 1))
    expect(guardianEvents[0]).toMatchObject({
      kind: 'record',
      event: {
        kind: 'session_meta',
        id: '00000000-0000-4000-8000-0000000000c3',
        sessionId: '00000000-0000-4000-8000-0000000000c1',
        parentThreadId: '00000000-0000-4000-8000-0000000000c1',
        agentRole: 'guardian',
        isSubAgent: true,
      },
    })
  })

  it('parses all existing Codex fixtures without throwing', () => {
    const files = [
      ...walkJsonl(join(FIXTURES, 'codex')),
      ...walkJsonl(join(FIXTURES, 'head', 'codex-sessions')),
    ]
    expect(files.length).toBeGreaterThan(5)

    const tally = new EventTally()
    for (const file of files) {
      for (const [idx, line] of linesOf(file).entries()) {
        const outcome = parseCodexLine(line, idx + 1, tally)
        expect(['record', 'unknown', 'malformed', 'blank']).toContain(outcome.kind)
      }
    }
    const snap = tally.snapshot()
    expect(snap.malformedLines).toBe(1)
    expect(snap.unknownTypes).toEqual(
      new Map([
        ['aurora_event', 1],
        ['event_msg/star_chart', 1],
      ]),
    )
  })

  it('detects usage_limit_exceeded via codex-sessions limitExceeded and counts unknown keys', () => {
    const tally = new EventTally()
    const hit = parseCodexLine(
      JSON.stringify({
        timestamp: '2026-11-20T14:00:00Z',
        type: 'event_msg',
        extraEnvelope: 1,
        payload: {
          type: 'task_complete',
          extraPayload: 2,
          error: { codex_error_info: 'usage_limit_exceeded' },
        },
      }),
      1,
      tally,
    )
    expect(hit).toMatchObject({
      kind: 'record',
      event: { kind: 'task_complete', limitExceeded: true },
    })
    expect(tally.snapshot().unknownKeys).toEqual(
      new Map([
        ['event_msg/task_complete.extraEnvelope', 1],
        ['event_msg/task_complete.extraPayload', 1],
      ]),
    )
    expect(statSync(join(FIXTURES, 'events', 'codex-events.jsonl')).isFile()).toBe(true)
  })
})

describe('runnerOfFile', () => {
  it('classifies Claude Code sessions and sub-agents', () => {
    expect(
      runnerOfFile(
        absPath('/home/dev/.claude/projects/-home-dev-app/00000000-0000-4000-8000-000000000001.jsonl'),
        '{"type":"user","sessionId":"00000000-0000-4000-8000-000000000001"}',
      ),
    ).toBe('claude_code')
    expect(
      runnerOfFile(
        absPath(
          '/home/dev/.claude/projects/-home-dev-app/00000000-0000-4000-8000-000000000001/subagents/agent-a0000000000000001.jsonl',
        ),
        null,
      ),
    ).toBe('claude_code')
  })

  it('classifies Codex rollouts', () => {
    expect(
      runnerOfFile(
        absPath(
          '/home/dev/.codex/sessions/2026/11/20/rollout-2026-11-20T09-20-00-00000000-0000-4000-8000-00000000000b.jsonl',
        ),
        '{"timestamp":"2026-11-20T14:20:00Z","type":"session_meta","payload":{"id":"00000000-0000-4000-8000-00000000000b"}}',
      ),
    ).toBe('codex')
    expect(
      runnerOfFile(
        absPath(
          'C:\\Users\\dev\\.codex\\sessions\\2026\\11\\20\\rollout-2026-11-20T09-20-00-00000000-0000-4000-8000-00000000000b.jsonl',
        ),
        null,
      ),
    ).toBe('codex')
  })

  it('classifies Antigravity transcript_full.jsonl and rejects truncated transcript.jsonl', () => {
    expect(
      runnerOfFile(
        absPath(
          '/home/dev/.gemini/antigravity-cli/brain/00000000-0000-4000-8000-000000000001/.system_generated/logs/transcript_full.jsonl',
        ),
        '{"step_index":0,"type":"USER_INPUT","source":"USER_EXPLICIT","created_at":"2026-11-20T14:00:00Z"}',
      ),
    ).toBe('agy')
    expect(
      runnerOfFile(
        absPath(
          '/home/dev/.gemini/antigravity-cli/brain/00000000-0000-4000-8000-000000000001/.system_generated/logs/transcript.jsonl',
        ),
        null,
      ),
    ).toBeNull()
  })

  it('rejects history.jsonl, tool-results, and mismatched first lines', () => {
    expect(runnerOfFile(absPath('/home/dev/.claude/history.jsonl'), '{"display":"hi"}')).toBeNull()
    expect(
      runnerOfFile(
        absPath('/home/dev/.claude/projects/-home-dev-app/s1/tool-results/agent-a1.jsonl'),
        null,
      ),
    ).toBeNull()
    expect(
      runnerOfFile(
        absPath(
          '/home/dev/.codex/sessions/2026/11/20/rollout-2026-11-20T09-20-00-00000000-0000-4000-8000-00000000000b.jsonl',
        ),
        'not json',
      ),
    ).toBeNull()
  })
})
