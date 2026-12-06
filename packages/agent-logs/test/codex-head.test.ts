import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import type { CodexLogPath } from '../src/codex-head.js'
import { codexLogPathOf, readCodexHead } from '../src/codex-head.js'
import { ABSENT, HEAD_LINES, readFact } from '../src/head.js'
import { absPath, instant, sessionId } from '../src/primitives.js'

const DAY = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'head',
  'codex-sessions',
  '2026',
  '11',
  '20',
)
const ROOT = '00000000-0000-4000-8000-00000000000b'
const FORK = '00000000-0000-4000-8000-00000000000c'
const GUARD = '00000000-0000-4000-8000-00000000000d'
const OLD = '00000000-0000-4000-8000-00000000000e'
const CWD = absPath('/home/dev/projects/example-app')

const NAMES: Readonly<Record<string, string>> = {
  [ROOT]: `rollout-2026-11-20T09-20-00-${ROOT}.jsonl`,
  [FORK]: `rollout-2026-11-20T09-25-00-${FORK}.jsonl`,
  [GUARD]: `rollout-2026-11-20T09-30-00-${GUARD}.jsonl`,
  [OLD]: `rollout-2026-11-20T09-35-00-${OLD}.jsonl`,
}

const nameOf = (id: string): string => {
  const name = NAMES[id]
  if (name === undefined) throw new Error(`no fixture for ${id}`)
  return name
}

const headOf = (id: string) => {
  const name = nameOf(id)
  const path = codexLogPathOf(name)
  if (path === null) throw new Error(`fixture name did not parse: ${name}`)
  const lines = readFileSync(join(DAY, name), 'utf8').split('\n')
  return readCodexHead(lines.at(-1) === '' ? lines.slice(0, -1) : lines, path)
}

const at = (iso: string) => readFact(instant(Date.parse(iso)))

const PATH: CodexLogPath = { session: sessionId(ROOT) }

const line = (
  type: string,
  payload: Readonly<Record<string, unknown>>,
  timestamp = '2026-11-20T14:20:00.000Z',
): string => JSON.stringify({ timestamp, type, payload })

const meta = (fields: Readonly<Record<string, unknown>> = {}): string =>
  line('session_meta', {
    id: ROOT,
    session_id: ROOT,
    timestamp: '2026-11-20T14:20:00.000Z',
    cwd: '/home/dev/app',
    cli_version: '0.140.0',
    source: 'exec',
    ...fields,
  })

describe('a rollout’s name gives its session', () => {
  it('from a bare name or a full path', () => {
    expect(codexLogPathOf(nameOf(ROOT))).toEqual({ session: ROOT })
    expect(codexLogPathOf(`/home/dev/.codex/sessions/2026/11/20/${nameOf(ROOT)}`)).toEqual({
      session: ROOT,
    })
    expect(codexLogPathOf(`C:\\dev\\sessions\\${nameOf(ROOT)}`)).toEqual({ session: ROOT })
  })

  it.each([
    [`rollout-${ROOT}.jsonl`],
    [`rollout-2026-11-20T09-20-00-${ROOT}.json`],
    [`session-2026-11-20T09-20-00-${ROOT}.jsonl`],
    ['rollout-2026-11-20T09-20-00-not-a-uuid.jsonl'],
  ])('refuses %s', (name) => {
    expect(codexLogPathOf(name)).toBeNull()
  })
})

describe('the head of a top-level rollout', () => {
  it('reads every fact and stops at the first turn_context', () => {
    expect(headOf(ROOT)).toEqual({
      runner: 'codex',
      sessionId: ROOT,
      startedAt: at('2026-11-20T14:20:00.000Z'),
      cwd: readFact(CWD),
      model: readFact('gpt-5.5-codex'),
      cliVersion: readFact('0.140.0'),
      lineage: { kind: 'root' },
      stop: 'complete',
      tally: {
        lines: 4,
        malformedLines: 0,
        unknownTypes: new Map(),
        unknownKeys: new Map(),
        skipped: new Map(),
      },
    })
  })

  it('starts at the UTC time in session_meta, not the local time in the name', () => {
    expect(nameOf(ROOT)).toContain('T09-20-00')
    expect(headOf(ROOT).startedAt).toEqual(at('2026-11-20T14:20:00.000Z'))
  })
})

describe('the head of a sub-agent rollout', () => {
  it('spawned by thread_spawn, and forked: the parent’s copied session_meta is passed over', () => {
    const head = headOf(FORK)
    expect(head.sessionId).toBe(FORK)
    expect(head.startedAt).toEqual(at('2026-11-20T14:25:00.000Z'))
    expect(head.model).toEqual(readFact('gpt-5.5-codex-mini'))
    expect(head.lineage).toEqual({
      kind: 'sub-agent',
      parent: readFact(ROOT),
      root: readFact(ROOT),
      agentType: readFact('explorer'),
      depth: readFact(1),
    })
    expect(head.tally.skipped).toEqual(
      new Map([['session_meta: not the first, so not this file’s', 1]]),
    )
    expect(head.stop).toBe('complete')
  })

  it('marked only by subagent.other, with its parent in the top-level key', () => {
    expect(headOf(GUARD).lineage).toEqual({
      kind: 'sub-agent',
      parent: readFact(ROOT),
      root: readFact(ROOT),
      agentType: readFact('guardian'),
      depth: ABSENT,
    })
  })

  it('marked by a bare subagent string', () => {
    const head = readCodexHead(
      [
        meta({
          id: FORK,
          session_id: ROOT,
          parent_thread_id: ROOT,
          source: { subagent: 'review' },
        }),
      ],
      { session: sessionId(FORK) },
    )
    expect(head.lineage).toEqual({
      kind: 'sub-agent',
      parent: readFact(ROOT),
      root: readFact(ROOT),
      agentType: readFact('review'),
      depth: ABSENT,
    })
  })

  it('with no parent named anywhere keeps the parent absent', () => {
    const head = readCodexHead(
      [meta({ id: FORK, session_id: ROOT, source: { subagent: { other: 'guardian' } } })],
      {
        session: sessionId(FORK),
      },
    )
    expect(head.lineage).toEqual({
      kind: 'sub-agent',
      parent: ABSENT,
      root: readFact(ROOT),
      agentType: readFact('guardian'),
      depth: ABSENT,
    })
  })

  it('that names itself as its run has no run, and says so', () => {
    const head = readCodexHead([meta({ id: FORK, session_id: FORK, parent_thread_id: ROOT })], {
      session: sessionId(FORK),
    })
    expect(head.lineage).toMatchObject({
      kind: 'sub-agent',
      parent: readFact(ROOT),
      root: ABSENT,
    })
    expect(head.tally.skipped).toEqual(
      new Map([['session_id: a sub-agent naming itself as its run', 1]]),
    )
  })

  it('whose two parent keys disagree takes thread_spawn’s, and counts it', () => {
    const head = readCodexHead(
      [
        meta({
          id: FORK,
          session_id: ROOT,
          parent_thread_id: GUARD,
          source: {
            subagent: { thread_spawn: { parent_thread_id: ROOT, depth: 1, agent_role: null } },
          },
        }),
      ],
      { session: sessionId(FORK) },
    )
    expect(head.lineage).toEqual({
      kind: 'sub-agent',
      parent: readFact(ROOT),
      root: readFact(ROOT),
      agentType: ABSENT,
      depth: readFact(1),
    })
    expect(head.tally.skipped).toEqual(new Map([['parent_thread_id: two that disagree', 1]]))
  })
})

describe('an older or damaged rollout', () => {
  const head = headOf(OLD)

  it('takes cwd from turn_context when session_meta has none', () => {
    expect(head.cwd).toEqual(readFact(CWD))
    expect(head.cliVersion).toEqual(ABSENT)
  })

  it('counts the broken line and the types it does not know', () => {
    expect(head.tally).toEqual({
      lines: 5,
      malformedLines: 1,
      unknownTypes: new Map([
        ['aurora_event', 1],
        ['event_msg/star_chart', 1],
      ]),
      unknownKeys: new Map(),
      skipped: new Map(),
    })
    expect(head.stop).toBe('complete')
  })
})

describe('reading Codex lines', () => {
  it('with no session_meta keeps the path’s id and holds the lineage absent', () => {
    const head = readCodexHead(
      [line('turn_context', { model: 'gpt-5.5-codex', cwd: '/home/dev/app' })],
      PATH,
    )
    expect(head.sessionId).toBe(ROOT)
    expect(head.lineage).toEqual(ABSENT)
    expect(head.cwd).toEqual(readFact(absPath('/home/dev/app')))
    expect(head.stop).toBe('end-of-input')
  })

  it('prefers session_meta’s cwd to turn_context’s', () => {
    const head = readCodexHead(
      [
        line('turn_context', { model: 'm', cwd: '/home/dev/turn' }),
        meta({ cwd: '/home/dev/meta' }),
      ],
      PATH,
    )
    expect(head.cwd).toEqual(readFact(absPath('/home/dev/meta')))
  })

  it('takes session_meta’s id over the name’s, and counts the disagreement', () => {
    const head = readCodexHead([meta({ id: FORK })], PATH)
    expect(head.sessionId).toBe(FORK)
    expect(head.tally.skipped).toEqual(
      new Map([['session_meta.id: not the one the path names', 1]]),
    )
  })

  it('counts unknown keys on the line, on session_meta and on turn_context', () => {
    const head = readCodexHead(
      [
        JSON.stringify({
          timestamp: '2026-11-20T14:20:00Z',
          type: 'session_meta',
          shimmer: 1,
          payload: { id: ROOT, halo: 2 },
        }),
        line('turn_context', { model: 'm', cwd: '/home/dev/app', glint: 3 }),
      ],
      PATH,
    )
    expect(head.tally.unknownKeys).toEqual(
      new Map([
        ['shimmer', 1],
        ['session_meta.halo', 1],
        ['turn_context.glint', 1],
      ]),
    )
  })

  it('passes over a relative cwd, a bad version and a bad start', () => {
    const head = readCodexHead(
      [
        meta({ cwd: 'app', cli_version: 7, timestamp: 'soon' }),
        line('turn_context', { model: 'm' }),
      ],
      PATH,
    )
    expect(head.cwd).toEqual(ABSENT)
    expect(head.cliVersion).toEqual(ABSENT)
    expect(head.startedAt).toEqual(at('2026-11-20T14:20:00.000Z'))
    expect(head.tally.skipped).toEqual(
      new Map([
        ['session_meta.timestamp: not ISO 8601', 1],
        ['session_meta.cwd: not an absolute path', 1],
        ['session_meta.cli_version: not a string', 1],
      ]),
    )
  })

  it('reads no more than HEAD_LINES lines', () => {
    const filler = Array.from({ length: HEAD_LINES }, () =>
      line('event_msg', { type: 'token_count' }),
    )
    const head = readCodexHead(
      [meta(), ...filler, line('turn_context', { model: 'late' })],
      PATH,
    )
    expect(head.model).toEqual(ABSENT)
    expect(head.stop).toBe('line-limit')
    expect(head.tally.lines).toBe(HEAD_LINES)
  })

  it('counts a line with no type and moves on', () => {
    const head = readCodexHead([JSON.stringify({ payload: {} }), meta()], PATH)
    expect(head.tally.skipped).toEqual(new Map([['a line with no type', 1]]))
    expect(head.cwd).toEqual(readFact(absPath('/home/dev/app')))
  })
})
