import { describe, expect, it } from 'vitest'

import { hitOf, limitExceeded, printOf, scan, shutUntil } from '../src/codex-rate-limits.js'
import { instant } from '../src/primitives.js'
import { codexFixtureLines } from './codex-lines.js'

describe('Codex rate-limit parsers', () => {
  it('scans fixture token_count, premium, and limit-hit lines', () => {
    const reading = scan(codexFixtureLines('rollout-mixed.jsonl')[7] ?? '')
    const premium = scan(codexFixtureLines('rollout-mixed.jsonl')[8] ?? '')
    const hit = scan(codexFixtureLines('hit-and-recovery.jsonl')[1] ?? '')

    expect(reading?.kind).toBe('reading')
    expect(premium).toBeNull()
    expect(hit?.kind).toBe('limit-hit')
  })

  it('derives a hit, keeps the latest shut reset, and prints the pinned window', () => {
    const event = scan(codexFixtureLines('hit-and-recovery.jsonl')[0] ?? '')
    expect(event?.kind).toBe('reading')
    if (event?.kind !== 'reading') throw new Error('fixture reading did not parse')

    const hit = hitOf(event, instant(Date.parse('2026-10-02T03:00:02.000Z')))
    expect(hit).toEqual({ windowMinutes: 300, resetsAt: 1790917200 })
    if (hit === null) throw new Error('fixture reading did not identify a shut window')
    expect(shutUntil([hit, { ...hit, resetsAt: hit.resetsAt + 1 }])).toEqual(
      new Map([[300, hit.resetsAt + 1]]),
    )
    const print = printOf(
      event,
      new Map([[300, hit.resetsAt]]),
      instant(Date.parse('2026-10-02T03:01:00Z')),
    )
    expect(print.kind).toBe('read')
    if (print.kind === 'read') {
      expect(print.windows.find((window) => window.window_minutes === 300)).toMatchObject({
        used_percent: 100,
        window_minutes: 300,
      })
    }
    expect(limitExceeded({ codex_error_info: 'usage_limit_exceeded' })).toBe(true)
  })
})
