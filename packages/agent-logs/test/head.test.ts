import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { readClaudeHead } from '../src/claude-head.js'
import { readCodexHead } from '../src/codex-head.js'
import { InvalidIdentifier, InvalidPath } from '../src/errors.js'
import { ABSENT, HEAD_LINES, earlierOf, instantOfIso, orFact, readFact } from '../src/head.js'
import { absPath, instant, isAbsolutePath, sessionId } from '../src/primitives.js'

const S = '00000000-0000-4000-8000-000000000001'

describe('an absolute path', () => {
  it.each([
    ['/home/dev/app'],
    ['C:\\dev\\app'],
    ['c:/dev/app'],
    ['\\\\wsl.localhost\\Ubuntu\\home\\dev'],
  ])('accepts %s', (path) => {
    expect(isAbsolutePath(path)).toBe(true)
    expect(absPath(path)).toBe(path)
  })

  it.each([['app'], ['./app'], ['~/app'], ['C:app'], ['file:///home/dev/app']])(
    'refuses %s',
    (path) => {
      expect(isAbsolutePath(path)).toBe(false)
      expect(() => absPath(path)).toThrow(InvalidPath)
    },
  )

  it('refuses an empty or padded path as an identifier would', () => {
    expect(isAbsolutePath('')).toBe(false)
    expect(isAbsolutePath(' /home/dev')).toBe(false)
    expect(() => absPath('')).toThrow(InvalidIdentifier)
    expect(() => absPath('/home/dev ')).toThrow(InvalidIdentifier)
  })
})

describe('the shared pieces', () => {
  it('reads ISO 8601 timestamps and refuses the rest', () => {
    expect(instantOfIso('2026-11-20T09:15:01.950Z')).toBe(
      Date.parse('2026-11-20T09:15:01.950Z'),
    )
    expect(instantOfIso('2026-11-20T09:15:01+01:00')).toBe(Date.parse('2026-11-20T08:15:01Z'))
    for (const bad of [
      'Nov 20 2026',
      '2026-11-20',
      '2026-13-45T99:99:99Z',
      1_790_000_000,
      null,
    ]) {
      expect(instantOfIso(bad)).toBeNull()
    }
  })

  it('keeps the earlier instant either way round, and a known one over none', () => {
    const a = instant(1)
    const b = instant(2)
    expect(earlierOf(a, b)).toBe(a)
    expect(earlierOf(b, a)).toBe(a)
    expect(earlierOf(null, b)).toBe(b)
    expect(earlierOf(a, null)).toBe(a)
  })

  it('takes the first read fact', () => {
    expect(orFact(readFact(1), readFact(2))).toEqual(readFact(1))
    expect(orFact(ABSENT, readFact(2))).toEqual(readFact(2))
    expect(orFact(ABSENT, ABSENT)).toEqual(ABSENT)
  })
})

/** Lines a log could hold: JSON of every shape, broken JSON, and text. */
const anyLine = fc.oneof(
  fc.string(),
  fc.json(),
  fc.jsonValue().map((v) => JSON.stringify({ type: 'session_meta', payload: v, timestamp: v })),
  fc.jsonValue().map((v) => JSON.stringify({ type: 'turn_context', payload: v })),
  fc
    .jsonValue()
    .map((v) => JSON.stringify({ type: 'assistant', message: v, cwd: v, version: v })),
  fc
    .record({ cwd: fc.string(), sessionId: fc.string(), timestamp: fc.string() })
    .map((r) => JSON.stringify(r)),
)

describe('a head never throws on what a log holds', () => {
  it('Claude Code: any lines give a head within the line cap', () => {
    fc.assert(
      fc.property(fc.array(anyLine, { maxLength: 80 }), (lines) => {
        const head = readClaudeHead(lines, { kind: 'session', session: sessionId(S) })
        expect(head.tally.lines).toBeLessThanOrEqual(Math.min(HEAD_LINES, lines.length))
        expect(head.sessionId).toBe(S)
      }),
    )
  })

  it('Codex: any lines give a head within the line cap', () => {
    fc.assert(
      fc.property(fc.array(anyLine, { maxLength: 80 }), (lines) => {
        const head = readCodexHead(lines, { session: sessionId(S) })
        expect(head.tally.lines).toBeLessThanOrEqual(Math.min(HEAD_LINES, lines.length))
        if (head.cwd.kind === 'read') expect(isAbsolutePath(head.cwd.value)).toBe(true)
      }),
    )
  })
})
