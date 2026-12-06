import { describe, expect, it } from 'vitest'

import { HEAD_LINES, readClaudeHead, readCodexHead } from '../src/session-head.js'
import { instant } from '../src/primitives.js'

const cwd = '/home/dev/projects/example-app'
const startedAt = instant(Date.parse('2026-11-20T09:15:01.950Z'))
const claude = (fields: Readonly<Record<string, unknown>>): string => JSON.stringify(fields)

describe('readClaudeHead', () => {
  it('finds cwd on the third line after retaining the first timestamp', () => {
    expect(readClaudeHead([
      claude({ type: 'summary', timestamp: '2026-11-20T09:15:01.950Z' }),
      claude({ type: 'user' }),
      claude({ cwd, timestamp: '2026-11-20T09:16:01.950Z' }),
    ])).toEqual({ cwd, startedAt })
  })

  it('returns a timestamp with null cwd when no cwd appears', () => {
    expect(readClaudeHead([claude({ timestamp: '2026-11-20T09:15:01.950Z' })]))
      .toEqual({ cwd: null, startedAt })
  })

  it('returns null when neither cwd nor timestamp appears', () => {
    expect(readClaudeHead([claude({ type: 'summary' })])).toBeNull()
  })

  it('does not reach cwd on line 51', () => {
    expect(readClaudeHead([...Array.from({ length: 50 }, () => claude({ type: 'summary' })), claude({ cwd, timestamp: '2026-11-20T09:15:01.950Z' })])).toBeNull()
  })

  it('skips malformed JSON', () => {
    expect(readClaudeHead(['{bad json', claude({ cwd, timestamp: '2026-11-20T09:15:01.950Z' })]))
      .toEqual({ cwd, startedAt })
  })

  it('pulls no more than HEAD_LINES from a long generator', () => {
    let pulled = 0
    function* many(): Generator<string> {
      for (let index = 0; index < 10_000; index += 1) {
        pulled += 1
        yield claude({ type: 'summary' })
      }
    }
    expect(readClaudeHead(many())).toBeNull()
    expect(pulled).toBe(HEAD_LINES)
  })
})

describe('readCodexHead', () => {
  it('reads cwd and timestamp from session_meta', () => {
    expect(readCodexHead([
      JSON.stringify({
        timestamp: '2026-11-20T09:15:01.950Z',
        type: 'session_meta',
        payload: { cwd },
      }),
    ])).toEqual({ cwd, startedAt })
  })

  it('returns null when the first line is not session_meta and no later one exists', () => {
    expect(readCodexHead([
      JSON.stringify({ timestamp: '2026-11-20T09:15:01.950Z', type: 'event_msg', payload: { cwd } }),
    ])).toBeNull()
  })
})
