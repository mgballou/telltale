import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import type { AgyLogEvent, LineOutcome } from '../../src/index.js'
import { EventTally, absPath, parseAgyLine, runnerOfFile } from '../../src/index.js'

const AGY_FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'agy')

const SHORT = join(
  AGY_FIXTURES,
  'brain/00000000-0000-4000-8000-0000000000a1/.system_generated/logs/transcript_full.jsonl',
)
const INTERRUPTED = join(
  AGY_FIXTURES,
  'brain/00000000-0000-4000-8000-0000000000a2/.system_generated/logs/transcript_full.jsonl',
)
const ODD = join(AGY_FIXTURES, 'odd-lines.jsonl')

const linesOf = (filePath: string): readonly string[] => {
  const raw = readFileSync(filePath, 'utf8').split('\n')
  return raw.at(-1) === '' ? raw.slice(0, -1) : raw
}

const walkAgyFixtures = (dir: string = AGY_FIXTURES): readonly string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return walkAgyFixtures(full)
    return entry.isFile() ? [full] : []
  })

interface Parsed {
  readonly outcomes: readonly LineOutcome<AgyLogEvent>[]
  readonly events: readonly AgyLogEvent[]
  readonly tally: EventTally
}

const parseFile = (filePath: string): Parsed => {
  const tally = new EventTally()
  const outcomes = linesOf(filePath).map((line, idx) => parseAgyLine(line, idx + 1, tally))
  const events = outcomes.flatMap((o) => (o.kind === 'record' ? [o.event] : []))
  return { outcomes, events, tally }
}

const plannerCalls = (events: readonly AgyLogEvent[]) =>
  events.flatMap((e) => (e.kind === 'planner_response' ? [e] : []))

/** Results the assembler would join positionally: the run of GENERIC / ERROR_MESSAGE lines after a planner line. */
const resultsAfter = (events: readonly AgyLogEvent[], stepIndex: number): number => {
  const start = events.findIndex((e) => e.stepIndex === stepIndex) + 1
  let count = 0
  for (const e of events.slice(start)) {
    if (e.kind !== 'generic' && e.kind !== 'error_message') break
    count += 1
  }
  return count
}

describe('parseAgyLine on the short session', () => {
  const { outcomes, events, tally } = parseFile(SHORT)

  it('parses every line into a record, with nothing unknown or malformed', () => {
    expect(outcomes.every((o) => o.kind === 'record')).toBe(true)
    const snap = tally.snapshot()
    expect(snap).toMatchObject({ lines: 11, records: 11, blanks: 0, malformedLines: 0 })
    expect(snap.unknownTypes.size).toBe(0)
    expect(snap.unknownKeys.size).toBe(0)
  })

  it('covers every event kind', () => {
    expect(events.map((e) => e.kind)).toEqual([
      'user_input',
      'system_message',
      'planner_response',
      'generic',
      'generic',
      'planner_response',
      'error_message',
      'planner_response',
      'generic',
      'checkpoint',
      'planner_response',
    ])
  })

  it('reads the person-typed prompt with its one-second timestamp', () => {
    expect(events[0]).toEqual({
      kind: 'user_input',
      stepIndex: 0,
      source: 'USER_EXPLICIT',
      status: 'DONE',
      createdAt: Date.parse('2026-11-20T10:00:00Z'),
      text: 'Add a test for the date parser.',
    })
  })

  it('gives a planner line two tool calls with step-indexed ids, its usage and its model', () => {
    const first = plannerCalls(events)[0]
    expect(first).toMatchObject({
      stepIndex: 2,
      model: 'gemini-3.8-flash-high',
      thinking: 'Read the parser, then run the tests.',
      text: null,
      usage: {
        inputTokens: 1200,
        outputTokens: 85,
        cacheReadTokens: 14000,
        cacheWrite5mTokens: 0,
        cacheWrite1hTokens: 0,
      },
    })
    expect(first?.toolCalls).toEqual([
      {
        callId: '2:0',
        index: 0,
        name: 'read_file',
        args: { Path: '/home/dev/projects/example-app/src/date.ts', StartLine: 1, EndLine: 40 },
      },
      {
        callId: '2:1',
        index: 1,
        name: 'run_command',
        args: {
          CommandLine: 'pnpm test',
          IsDaemon: false,
          WaitMsBeforeAsync: 5000,
          toolSummary: 'Run the tests',
        },
      },
    ])
    expect(resultsAfter(events, 2)).toBe(2)
  })

  it('leaves the model null on a planner line that names none', () => {
    expect(plannerCalls(events)[1]).toMatchObject({ stepIndex: 5, model: null })
  })

  it('reads an ERROR_MESSAGE result with its error text', () => {
    expect(events[6]).toMatchObject({
      kind: 'error_message',
      stepIndex: 6,
      source: 'SYSTEM',
      text: 'The edit did not apply.',
      error: 'Target text was not found in the file.',
    })
    expect(resultsAfter(events, 5)).toBe(1)
  })

  it('marks a GENERIC result as an error by its status or its error field', () => {
    expect(events[3]).toMatchObject({ kind: 'generic', isError: false, error: null, media: [] })
    expect(events[8]).toMatchObject({
      kind: 'generic',
      status: 'ERROR',
      isError: true,
      error: 'The path is outside the workspace.',
    })
  })

  it('reads a CHECKPOINT with tokens and no model', () => {
    const checkpoint = events[9]
    expect(checkpoint).toMatchObject({
      kind: 'checkpoint',
      stepIndex: 9,
      usage: { inputTokens: 16000, outputTokens: 420, cacheReadTokens: 0 },
    })
    expect(checkpoint !== undefined && 'model' in checkpoint).toBe(false)
  })

  it('reads a SYSTEM_MESSAGE and a final answer with no tool calls', () => {
    expect(events[1]).toMatchObject({ kind: 'system_message', source: 'SYSTEM' })
    expect(events[10]).toMatchObject({
      kind: 'planner_response',
      toolCalls: [],
      text: expect.stringContaining('the write was refused') as unknown,
    })
  })
})

describe('parseAgyLine on the interrupted session', () => {
  const { outcomes, events, tally } = parseFile(INTERRUPTED)

  it('parses every line into a record', () => {
    expect(outcomes.every((o) => o.kind === 'record')).toBe(true)
    expect(tally.snapshot()).toMatchObject({ lines: 10, records: 10, malformedLines: 0 })
  })

  it('leaves calls unjoined where a person interrupts mid-turn', () => {
    const interrupted = plannerCalls(events).find((e) => e.stepIndex === 3)
    expect(interrupted?.toolCalls.map((c) => c.callId)).toEqual(['3:0', '3:1', '3:2'])
    expect(resultsAfter(events, 3)).toBe(2)
    expect(events[5]).toMatchObject({ kind: 'generic', status: 'RUNNING', isError: false })
    expect(events[6]).toMatchObject({ kind: 'user_input', text: 'Stop. Use the main branch instead.' })
  })

  it('leaves both calls of the trailing planner line unjoined', () => {
    const last = events.at(-1)
    expect(last).toMatchObject({ kind: 'planner_response', stepIndex: 9 })
    expect(last?.kind === 'planner_response' ? last.toolCalls.map((c) => c.callId) : []).toEqual([
      '9:0',
      '9:1',
    ])
    expect(resultsAfter(events, 9)).toBe(0)
  })

  it('keeps the sub-agent spawn call and the child id in its result text', () => {
    expect(plannerCalls(events)[0]?.toolCalls[0]).toMatchObject({
      callId: '1:0',
      name: 'invoke_subagent',
      args: { TypeName: 'research' },
    })
    expect(events[2]).toMatchObject({
      kind: 'generic',
      text: expect.stringContaining('00000000-0000-4000-8000-0000000000a3') as unknown,
    })
  })

  it('reads media on a GENERIC result', () => {
    expect(events[8]).toMatchObject({
      kind: 'generic',
      media: [
        { mimeType: 'image/png', uri: 'file:///home/dev/projects/example-app/out/build-icon.png' },
      ],
    })
  })
})

describe('parseAgyLine on odd lines', () => {
  const { outcomes, tally } = parseFile(ODD)

  it('counts a blank, an unknown kind, unknown keys and two malformed lines, and never throws', () => {
    expect(outcomes.map((o) => o.kind)).toEqual([
      'record',
      'blank',
      'unknown',
      'record',
      'malformed',
      'malformed',
    ])
    expect(outcomes[2]).toEqual({ kind: 'unknown', type: 'BROWSER_ACTION' })
    const snap = tally.snapshot()
    expect(snap).toMatchObject({ lines: 6, records: 2, blanks: 1, malformedLines: 2 })
    expect([...snap.unknownTypes]).toEqual([['BROWSER_ACTION', 1]])
    expect([...snap.unknownKeys].sort()).toEqual([
      ['PLANNER_RESPONSE.latency_ms', 1],
      ['PLANNER_RESPONSE.tool_calls.id', 1],
    ])
  })

  it('names why a line is malformed', () => {
    const noStep = outcomes[4]
    const cut = outcomes[5]
    expect(noStep?.kind === 'malformed' ? noStep.error.message : '').toMatch(/GENERIC/)
    expect(cut?.kind === 'malformed' ? cut.error.message : '').toMatch(/Line 6/)
  })

  it('treats a tool call with no name and a fractional step index as malformed', () => {
    const noName = JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-11-22T09:00:00Z',
      tool_calls: [{ args: {} }],
    })
    expect(parseAgyLine(noName, 1).kind).toBe('malformed')
    expect(parseAgyLine('{"step_index":1.5,"type":"USER_INPUT"}', 1).kind).toBe('malformed')
    expect(parseAgyLine('[1,2]', 1).kind).toBe('malformed')
  })

  it('works with no tally', () => {
    expect(parseAgyLine('', 1)).toEqual({ kind: 'blank' })
    expect(parseAgyLine('{"step_index":0,"type":"USER_INPUT","content":"hi"}', 1)).toMatchObject({
      kind: 'record',
      event: { kind: 'user_input', text: 'hi', source: null, status: null, createdAt: null },
    })
  })
})

describe('the agy fixture tree', () => {
  it('names each transcript as an agy file, by path and first line', () => {
    const transcripts = walkAgyFixtures().filter((f) => f.endsWith('transcript_full.jsonl'))
    expect(transcripts.map((f) => relative(AGY_FIXTURES, f)).sort()).toEqual([
      'brain/00000000-0000-4000-8000-0000000000a1/.system_generated/logs/transcript_full.jsonl',
      'brain/00000000-0000-4000-8000-0000000000a2/.system_generated/logs/transcript_full.jsonl',
    ])
    for (const file of transcripts) {
      expect(runnerOfFile(absPath(file), linesOf(file)[0] ?? null)).toBe('agy')
    }
  })
})
