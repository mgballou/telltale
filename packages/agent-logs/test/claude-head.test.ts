import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import type { ClaudeLogPath } from '../src/claude-head.js'
import { claudeAgentMetaOf, claudeLogPathOf, readClaudeHead } from '../src/claude-head.js'
import { ABSENT, HEAD_LINES, readFact } from '../src/head.js'
import { absPath, instant, sessionId } from '../src/primitives.js'

const ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'head',
  'claude-projects',
)
const SLUG = '-home-dev-projects-example-app'
const S1 = '00000000-0000-4000-8000-000000000001'
const S2 = '00000000-0000-4000-8000-000000000002'
const A1 = 'a0000000000000001'
const A2 = 'a0000000000000002'
const CWD = absPath('/home/dev/projects/example-app')

const text = (relative: string): string => readFileSync(join(ROOT, relative), 'utf8')

/** A file's lines as a reader sees them: the empty string after the last newline is not a line. */
const linesOf = (relative: string): readonly string[] => {
  const lines = text(relative).split('\n')
  return lines.at(-1) === '' ? lines.slice(0, -1) : lines
}

const pathOf = (relative: string): ClaudeLogPath => {
  const at = claudeLogPathOf(relative)
  if (at === null) throw new Error(`fixture path did not parse: ${relative}`)
  return at
}

const metaOf = (relative: string) => claudeAgentMetaOf(text(relative))

const at = (iso: string) => readFact(instant(Date.parse(iso)))

const record = (fields: Readonly<Record<string, unknown>>): string =>
  JSON.stringify({ sessionId: S1, ...fields })

const SESSION: ClaudeLogPath = { kind: 'session', session: sessionId(S1) }

describe('where a Claude Code transcript sits says what it is', () => {
  it('reads a session file', () => {
    expect(claudeLogPathOf(`${SLUG}/${S1}.jsonl`)).toEqual({ kind: 'session', session: S1 })
  })

  it('reads a sub-agent file, whose own id is its file name', () => {
    expect(claudeLogPathOf(`${SLUG}/${S1}/subagents/agent-${A1}.jsonl`)).toEqual({
      kind: 'sub-agent',
      session: S1,
      agent: `agent-${A1}`,
      agentId: A1,
    })
  })

  it('takes either separator and a leading ./', () => {
    expect(claudeLogPathOf(`.\\${SLUG}\\${S1}.jsonl`)).toEqual({ kind: 'session', session: S1 })
  })

  it.each([
    [`${SLUG}/${S1}.json`],
    [`${S1}.jsonl`],
    [`${SLUG}/${S1}/tool-results/agent-${A1}.jsonl`],
    [`${SLUG}/${S1}/subagents/helper.jsonl`],
    [`${SLUG}/${S1}/subagents/agent-.jsonl`],
    [`${SLUG}/${S1}/subagents/agent-${A1}.meta.json`],
    [`${SLUG}/ ${S1}.jsonl`],
    [`/${S1}.jsonl`],
    [`${SLUG}/${S1}/subagents/nested/agent-${A1}.jsonl`],
  ])('refuses %s', (relative) => {
    expect(claudeLogPathOf(relative)).toBeNull()
  })
})

describe('a sub-agent meta file', () => {
  it('names the type and depth, and at depth 1 no parent agent', () => {
    expect(metaOf(`${SLUG}/${S1}/subagents/agent-${A1}.meta.json`)).toEqual({
      agentType: readFact('Explore'),
      parentAgentId: ABSENT,
      spawnDepth: readFact(1),
      unknownKeys: [],
    })
  })

  it('names the parent agent at depth 2, and lists keys it does not know', () => {
    expect(metaOf(`${SLUG}/${S1}/subagents/agent-${A2}.meta.json`)).toEqual({
      agentType: readFact('general-purpose'),
      parentAgentId: readFact(A1),
      spawnDepth: readFact(2),
      unknownKeys: ['sparkleLevel'],
    })
  })

  it.each([['not json'], ['[]'], ['null'], ['"Explore"']])('is null for %s', (raw) => {
    expect(claudeAgentMetaOf(raw)).toBeNull()
  })

  it('holds a depth below 1, an empty type or a padded parent as absent', () => {
    expect(
      claudeAgentMetaOf(JSON.stringify({ agentType: '', parentAgentId: ' a1', spawnDepth: 0 })),
    ).toEqual({ agentType: ABSENT, parentAgentId: ABSENT, spawnDepth: ABSENT, unknownKeys: [] })
  })
})

describe('the head of a Claude Code session', () => {
  const relative = `${SLUG}/${S1}.jsonl`
  const head = readClaudeHead(linesOf(relative), pathOf(relative))

  it('reads every fact and stops at the first real model', () => {
    expect(head).toEqual({
      runner: 'claude_code',
      sessionId: S1,
      startedAt: at('2026-11-20T09:15:01.950Z'),
      cwd: readFact(CWD),
      model: readFact('claude-opus-5-5'),
      cliVersion: readFact('2.9.0'),
      lineage: { kind: 'root' },
      stop: 'complete',
      tally: {
        lines: 10,
        malformedLines: 0,
        unknownTypes: new Map([['comet-trail', 1]]),
        unknownKeys: new Map([['glimmer', 1]]),
        skipped: new Map([['model: <synthetic>', 1]]),
      },
    })
  })

  it('takes the earliest timestamp, not the first', () => {
    expect(head.startedAt).toEqual(at('2026-11-20T09:15:01.950Z'))
  })

  it('reads nothing past the line that completed it', () => {
    expect(linesOf(relative)).toHaveLength(11)
    expect(head.cwd).toEqual(readFact(CWD))
  })
})

describe('a session with no cwd in its head', () => {
  const relative = `${SLUG}/${S2}.jsonl`
  const head = readClaudeHead(linesOf(relative), pathOf(relative))

  it('holds cwd as absent and never rebuilds it from the slug', () => {
    expect(head.cwd).toEqual(ABSENT)
    expect(JSON.stringify(head)).not.toContain('/home/dev/projects/example')
  })

  it('still has its start, and counts the broken line', () => {
    expect(head.startedAt).toEqual(at('2026-11-21T10:00:00.000Z'))
    expect(head.model).toEqual(ABSENT)
    expect(head.cliVersion).toEqual(ABSENT)
    expect(head.stop).toBe('end-of-input')
    expect(head.tally.lines).toBe(5)
    expect(head.tally.malformedLines).toBe(1)
  })
})

describe('the head of a sub-agent', () => {
  it('at depth 1 is spawned by the folder’s session', () => {
    const relative = `${SLUG}/${S1}/subagents/agent-${A1}.jsonl`
    const head = readClaudeHead(
      linesOf(relative),
      pathOf(relative),
      metaOf(`${SLUG}/${S1}/subagents/agent-${A1}.meta.json`),
    )
    expect(head).toEqual({
      runner: 'claude_code',
      sessionId: `agent-${A1}`,
      startedAt: at('2026-11-20T09:16:00.000Z'),
      cwd: readFact(CWD),
      model: readFact('claude-haiku-4-5'),
      cliVersion: readFact('2.9.0'),
      lineage: {
        kind: 'sub-agent',
        parent: readFact(S1),
        root: readFact(S1),
        agentType: readFact('Explore'),
        depth: readFact(1),
      },
      stop: 'complete',
      tally: {
        lines: 3,
        malformedLines: 0,
        unknownTypes: new Map(),
        unknownKeys: new Map(),
        skipped: new Map(),
      },
    })
  })

  it('at depth 2 is spawned by the sub-agent its meta names, in the same run', () => {
    const relative = `${SLUG}/${S1}/subagents/agent-${A2}.jsonl`
    const head = readClaudeHead(
      linesOf(relative),
      pathOf(relative),
      metaOf(`${SLUG}/${S1}/subagents/agent-${A2}.meta.json`),
    )
    expect(head.lineage).toEqual({
      kind: 'sub-agent',
      parent: readFact(`agent-${A1}`),
      root: readFact(S1),
      agentType: readFact('general-purpose'),
      depth: readFact(2),
    })
    expect(head.tally.unknownKeys).toEqual(new Map([['meta.sparkleLevel', 1]]))
  })

  it('with no meta file has a run but no known spawner', () => {
    const relative = `${SLUG}/${S1}/subagents/agent-${A2}.jsonl`
    const head = readClaudeHead(linesOf(relative), pathOf(relative), null)
    expect(head.lineage).toEqual({
      kind: 'sub-agent',
      parent: ABSENT,
      root: readFact(S1),
      agentType: ABSENT,
      depth: ABSENT,
    })
    expect(head.tally.skipped).toEqual(new Map([['agent meta: none beside the file', 1]]))
  })
})

describe('reading Claude Code lines', () => {
  const filler = (n: number): string[] =>
    Array.from({ length: n }, () => record({ type: 'mode', mode: 'normal' }))

  it('reads no more than HEAD_LINES lines', () => {
    const lines = [...filler(HEAD_LINES), record({ type: 'user', cwd: '/home/dev/late' })]
    const head = readClaudeHead(lines, SESSION)
    expect(head.cwd).toEqual(ABSENT)
    expect(head.stop).toBe('line-limit')
    expect(head.tally.lines).toBe(HEAD_LINES)
  })

  it('reads a cwd on the last line it may', () => {
    const lines = [...filler(HEAD_LINES - 1), record({ type: 'user', cwd: '/home/dev/late' })]
    expect(readClaudeHead(lines, SESSION).cwd).toEqual(readFact(absPath('/home/dev/late')))
  })

  it('pulls no line past the one that completed the head', () => {
    let pulled = 0
    function* lines(): Generator<string> {
      const head = [
        record({
          type: 'user',
          cwd: '/home/dev/app',
          version: '2.9.0',
          timestamp: '2026-11-20T09:00:00Z',
        }),
        record({ type: 'assistant', message: { model: 'claude-opus-5-5' } }),
      ]
      for (const line of [...head, ...filler(100)]) {
        pulled += 1
        yield line
      }
    }
    expect(readClaudeHead(lines(), SESSION).stop).toBe('complete')
    expect(pulled).toBe(2)
  })

  it('passes over a relative cwd and takes the next absolute one', () => {
    const head = readClaudeHead(
      [
        record({ type: 'user', cwd: 'projects/app' }),
        record({ type: 'user', cwd: '/home/dev/app' }),
      ],
      SESSION,
    )
    expect(head.cwd).toEqual(readFact(absPath('/home/dev/app')))
    expect(head.tally.skipped).toEqual(new Map([['cwd: not an absolute path', 1]]))
  })

  it('reads a Windows cwd', () => {
    const head = readClaudeHead([record({ type: 'user', cwd: 'C:\\dev\\app' })], SESSION)
    expect(head.cwd).toEqual(readFact(absPath('C:\\dev\\app')))
  })

  it('counts a sessionId other than the path’s, a bad timestamp and a typeless record', () => {
    const head = readClaudeHead(
      [
        JSON.stringify({ type: 'mode', sessionId: S2 }),
        record({ type: 'mode', timestamp: 'yesterday' }),
        record({ mode: 'normal' }),
        '[1, 2]',
        '',
      ],
      SESSION,
    )
    expect(head.startedAt).toEqual(ABSENT)
    expect(head.tally).toEqual({
      lines: 5,
      malformedLines: 1,
      unknownTypes: new Map(),
      unknownKeys: new Map(),
      skipped: new Map([
        ['sessionId: not the one the path names', 1],
        ['timestamp: not ISO 8601', 1],
        ['a record with no type', 1],
      ]),
    })
  })

  it('counts meta handed in for a session file, and ignores it', () => {
    const meta = claudeAgentMetaOf('{"agentType":"Explore","spawnDepth":1}')
    const head = readClaudeHead([], SESSION, meta)
    expect(head.lineage).toEqual({ kind: 'root' })
    expect(head.tally.skipped).toEqual(new Map([['agent meta: given for a session file', 1]]))
  })
})
