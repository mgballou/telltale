import { readFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { claudeAgentMetaOf, claudeLogPathOf, readClaudeHead, readClaudeHeadFile } from '../../src/claude-head.js'
import { codexLogPathOf, readCodexHead, readCodexHeadFile } from '../../src/codex-head.js'
import type { HeadFile, SessionHead } from '../../src/head.js'
import { ABSENT, HEAD_BYTES, HEAD_LINES, readFact } from '../../src/head.js'
import { nodeFileAccess } from '../../src/node/file-access-node.js'
import { absPath } from '../../src/primitives.js'

const files = nodeFileAccess()

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'fixtures', 'head')
const CLAUDE = join(FIXTURES, 'claude-projects')
const CODEX_DAY = join(FIXTURES, 'codex-sessions', '2026', '11', '20')
const SLUG = '-home-dev-projects-example-app'
const S1 = '00000000-0000-4000-8000-000000000001'
const S2 = '00000000-0000-4000-8000-000000000002'
const A1 = 'a0000000000000001'
const A2 = 'a0000000000000002'
const ROLLOUT = '00000000-0000-4000-8000-00000000000b'
const ROLLOUT_NAME = `rollout-2026-11-20T09-20-00-${ROLLOUT}.jsonl`

const scratch = (): Promise<string> => mkdtemp(join(tmpdir(), 'agent-logs-head-'))

const headOf = (read: HeadFile): SessionHead => {
  if (read.kind !== 'head') throw new Error(`expected a head, got: ${read.why}`)
  return read.head
}

const linesIn = (path: string): readonly string[] => {
  const lines = readFileSync(path, 'utf8').split('\n')
  return lines.at(-1) === '' ? lines.slice(0, -1) : lines
}

const metaLine = (fields: Readonly<Record<string, unknown>> = {}): string =>
  JSON.stringify({
    timestamp: '2026-11-20T14:20:00.004Z',
    type: 'session_meta',
    payload: {
      id: ROLLOUT,
      session_id: ROLLOUT,
      timestamp: '2026-11-20T14:20:00.000Z',
      cwd: '/home/dev/app',
      cli_version: '0.140.0',
      source: 'exec',
      ...fields,
    },
  })

const turnLine = JSON.stringify({
  timestamp: '2026-11-20T14:20:01.000Z',
  type: 'turn_context',
  payload: { model: 'gpt-5.5-codex', cwd: '/home/dev/app' },
})

/** A response_item line of about `bytes` bytes. */
const bigLine = (bytes: number): string =>
  JSON.stringify({
    timestamp: '2026-11-20T14:20:00.500Z',
    type: 'response_item',
    payload: { type: 'message', role: 'user', content: 'x'.repeat(bytes) },
  })

const rolloutIn = async (lines: readonly string[], ending = '\n'): Promise<string> => {
  const path = join(await scratch(), ROLLOUT_NAME)
  await writeFile(path, lines.join('\n') + ending)
  return path
}

describe('reading a head from disk gives what the lines give', () => {
  it.each([
    [`${SLUG}/${S1}.jsonl`],
    [`${SLUG}/${S2}.jsonl`],
    [`${SLUG}/${S1}/subagents/agent-${A1}.jsonl`],
    [`${SLUG}/${S1}/subagents/agent-${A2}.jsonl`],
  ])('Claude Code: %s', async (relative) => {
    const at = claudeLogPathOf(relative)
    if (at === null) throw new Error('fixture path did not parse')
    const path = join(CLAUDE, relative)
    const meta =
      at.kind === 'sub-agent'
        ? claudeAgentMetaOf(readFileSync(path.replace(/\.jsonl$/, '.meta.json'), 'utf8'))
        : null

    const fromDisk = headOf(await readClaudeHeadFile(files, absPath(CLAUDE), relative))
    expect(fromDisk).toEqual(readClaudeHead(linesIn(path), at, meta))
  })

  it.each([
    [ROLLOUT_NAME],
    ['rollout-2026-11-20T09-25-00-00000000-0000-4000-8000-00000000000c.jsonl'],
    ['rollout-2026-11-20T09-30-00-00000000-0000-4000-8000-00000000000d.jsonl'],
    ['rollout-2026-11-20T09-35-00-00000000-0000-4000-8000-00000000000e.jsonl'],
  ])('Codex: %s', async (name) => {
    const at = codexLogPathOf(name)
    if (at === null) throw new Error('fixture name did not parse')
    const path = join(CODEX_DAY, name)
    expect(headOf(await readCodexHeadFile(files, absPath(path)))).toEqual(readCodexHead(linesIn(path), at))
  })

  it('reads the sub-agent’s meta file from beside it', async () => {
    const head = headOf(
      await readClaudeHeadFile(files, absPath(CLAUDE), `${SLUG}/${S1}/subagents/agent-${A2}.jsonl`),
    )
    expect(head.lineage).toMatchObject({
      kind: 'sub-agent',
      parent: readFact(`agent-${A1}`),
      depth: readFact(2),
    })
  })

  it('without a meta file beside it, holds the spawner absent', async () => {
    const root = await scratch()
    const relative = `${SLUG}/${S1}/subagents/agent-${A2}.jsonl`
    await mkdir(dirname(join(root, relative)), { recursive: true })
    await copyFile(join(CLAUDE, relative), join(root, relative))

    const head = headOf(await readClaudeHeadFile(files, absPath(root), relative))
    expect(head.lineage).toEqual({
      kind: 'sub-agent',
      parent: ABSENT,
      root: readFact(S1),
      agentType: ABSENT,
      depth: ABSENT,
    })
  })
})

describe('what cannot be read is said, not thrown', () => {
  it('a path that is not where Claude Code writes', async () => {
    expect(await readClaudeHeadFile(files, absPath(CLAUDE), `${SLUG}/notes.txt`)).toEqual({
      kind: 'unread',
      why: `${SLUG}/notes.txt is not where Claude Code writes a transcript`,
    })
  })

  it('a name that is not a rollout’s', async () => {
    expect(await readCodexHeadFile(files, absPath('/home/dev/sessions/notes.jsonl'))).toEqual({
      kind: 'unread',
      why: '/home/dev/sessions/notes.jsonl is not named as a Codex rollout is',
    })
  })

  it('a file that is not there', async () => {
    const read = await readCodexHeadFile(files, absPath(join(await scratch(), ROLLOUT_NAME)))
    expect(read.kind).toBe('unread')
    if (read.kind === 'unread') expect(read.why).toMatch(/^cannot read .*Path not found/)
  })

  it('a directory where the file should be', async () => {
    const path = join(await scratch(), ROLLOUT_NAME)
    await mkdir(path)
    const read = await readCodexHeadFile(files, absPath(path))
    expect(read.kind).toBe('unread')
  })
})

describe('the byte budget', () => {
  it('is one MiB', () => {
    expect(HEAD_BYTES).toBe(1_048_576)
  })

  it('stops at the budget, keeping what it read before it', async () => {
    const path = await rolloutIn([metaLine(), bigLine(300_000), turnLine])
    const head = headOf(await readCodexHeadFile(files, absPath(path), 64 * 1024))
    expect(head.stop).toBe('byte-limit')
    expect(head.cwd).toEqual(readFact(absPath('/home/dev/app')))
    expect(head.model).toEqual(ABSENT)
    expect(head.tally.lines).toBe(1)
  })

  it('reads past a 300 KB line within the default budget', async () => {
    const path = await rolloutIn([metaLine(), bigLine(300_000), turnLine])
    const head = headOf(await readCodexHeadFile(files, absPath(path)))
    expect(head.stop).toBe('complete')
    expect(head.model).toEqual(readFact('gpt-5.5-codex'))
    expect(head.tally.lines).toBe(3)
  })

  it('stops at fifty lines in a file of short ones', async () => {
    const filler = Array.from({ length: 80 }, () => bigLine(10))
    const head = headOf(
      await readCodexHeadFile(files, absPath(await rolloutIn([metaLine(), ...filler, turnLine]))),
    )
    expect(head.stop).toBe('line-limit')
    expect(head.tally.lines).toBe(HEAD_LINES)
  })
})

describe('decoding and line ends', () => {
  it('decodes a character split across two chunks once, whole', async () => {
    const lineWith = (pad: string) => {
      const cwd = `/home/dev/${pad}${'é'.repeat(40_000)}`
      const line = JSON.stringify({
        timestamp: '2026-11-20T14:20:00.000Z',
        type: 'session_meta',
        payload: { id: ROLLOUT, cwd },
      })
      return { cwd, line }
    }
    // One of the two puts the 64 KiB chunk boundary inside a two-byte é.
    const splits = ({ line }: { line: string }): boolean =>
      Buffer.from(line, 'utf8').subarray(65_535, 65_537).toString('utf8') === 'é'
    const { cwd, line } = [lineWith(''), lineWith('x')].find(splits) ?? lineWith('')
    expect(splits({ line })).toBe(true)

    const head = headOf(await readCodexHeadFile(files, absPath(await rolloutIn([line, turnLine]))))
    expect(head.cwd).toEqual(readFact(absPath(cwd)))
    expect(head.tally.malformedLines).toBe(0)
  })

  it('leaves a last line with no newline unread: it is still being written', async () => {
    const path = await rolloutIn([metaLine(), turnLine], '')
    const head = headOf(await readCodexHeadFile(files, absPath(path)))
    expect(head.model).toEqual(ABSENT)
    expect(head.tally.lines).toBe(1)
    expect(head.tally.malformedLines).toBe(0)
    expect(head.stop).toBe('end-of-input')
  })

  it('reads lines that end in CRLF', async () => {
    const head = headOf(
      await readCodexHeadFile(files, absPath(await rolloutIn([metaLine(), turnLine], '\r\n'))),
    )
    expect(head.model).toEqual(readFact('gpt-5.5-codex'))
  })

  it('gives an empty file an empty head', async () => {
    const head = headOf(await readCodexHeadFile(files, absPath(await rolloutIn([], ''))))
    expect(head).toMatchObject({ sessionId: ROLLOUT, lineage: ABSENT, stop: 'end-of-input' })
    expect(head.tally.lines).toBe(0)
  })
})
