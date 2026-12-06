/**
 * The pure half of the Codex session reader, run over files held in memory.
 * The same rules against real files on disk are in
 * `node/codex-sessions-node.test.ts`.
 */

import { describe, expect, it } from 'vitest'

import type { CodexReading, CodexSessionFiles, RolloutFile } from '../src/codex-sessions.js'
import {
  FIRST_CHUNK,
  codexEventOf,
  codexSessionsReader,
  hitOf,
  isRolloutName,
  limitExceeded,
  printOf,
  readCodexTail,
  scanCodexLines,
  shutUntil,
} from '../src/codex-sessions.js'
import { instant } from '../src/primitives.js'
import {
  RESET_5H,
  RESET_7D,
  T0,
  chatter,
  codexFixtureLines,
  limitHit,
  limitHitKeyed,
  now,
  premium,
  reading,
} from './codex-lines.js'

/* --------------------------------------------------------------- memory -- */

interface Read { readonly path: string; readonly start: number; readonly end: number }

/** A sessions folder in memory, which records every range it was asked for. */
function memoryFiles(): {
  readonly files: CodexSessionFiles
  readonly put: (path: string, lines: readonly string[], mtimeSec: number) => void
  readonly drop: (path: string) => void
  readonly reads: Read[]
} {
  const held = new Map<string, { readonly bytes: Uint8Array; readonly mtimeMs: number }>()
  const reads: Read[] = []
  const files: CodexSessionFiles = {
    rollouts: (): Promise<readonly RolloutFile[]> =>
      Promise.resolve(
        [...held].map(([path, f]) => ({ path, mtimeMs: f.mtimeMs, size: f.bytes.length })),
      ),
    readText: (path, start, end) => {
      reads.push({ path, start, end })
      const f = held.get(path)
      if (f === undefined) return Promise.reject(new Error(`no file ${path}`))
      return Promise.resolve(new TextDecoder().decode(f.bytes.subarray(start, end)))
    },
  }
  return {
    files,
    put: (path, lines, mtimeSec) =>
      held.set(path, {
        bytes: new TextEncoder().encode(`${lines.join('\n')}\n`),
        mtimeMs: mtimeSec * 1000,
      }),
    drop: (path) => held.delete(path),
    reads,
  }
}

const atSec = (sec: number) => instant(sec * 1000)

/* ---------------------------------------------------------------- events -- */

describe('codexEventOf', () => {
  it('reads a token_count with windows as a reading, at its own timestamp', () => {
    expect(codexEventOf(reading(T0, 22))).toEqual({
      kind: 'reading',
      at: atSec(T0),
      limits: {
        primary: { used_percent: 22, window_minutes: 300, resets_at: RESET_5H },
        secondary: { used_percent: 40, window_minutes: 10080, resets_at: RESET_7D },
      },
    })
  })

  it('reads the premium token_count, with both windows null, as no event', () => {
    expect(codexEventOf(premium(T0))).toBeNull()
  })

  it('reads a usage_limit_exceeded turn as a limit hit, in both forms', () => {
    expect(codexEventOf(limitHit(T0 + 5))).toEqual({ kind: 'limit-hit', at: atSec(T0 + 5) })
    expect(codexEventOf(limitHitKeyed(T0 + 5))).toEqual({ kind: 'limit-hit', at: atSec(T0 + 5) })
  })

  it('reads every other line as no event', () => {
    expect(codexEventOf(chatter(T0))).toBeNull()
    expect(codexEventOf('{"timestamp": "2026-10-02T03:00:00Z", "payload": {"type": "token_c')).toBeNull()
    expect(codexEventOf('')).toBeNull()
  })

  it('needs a timestamp it can read', () => {
    const noStamp = reading(T0, 22).replace(/"timestamp":"[^"]*",/, '')
    expect(codexEventOf(noStamp)).toBeNull()
    const badStamp = reading(T0, 22).replace(/"timestamp":"[^"]*"/, '"timestamp":"yesterday"')
    expect(codexEventOf(badStamp)).toBeNull()
  })

  it('keeps only the numeric fields of a window', () => {
    const odd = JSON.stringify({
      timestamp: '2026-10-02T03:00:00Z',
      payload: {
        type: 'token_count',
        rate_limits: { primary: { used_percent: '22', window_minutes: 300 }, secondary: 7 },
      },
    })
    expect(codexEventOf(odd)).toMatchObject({
      kind: 'reading',
      limits: { primary: { window_minutes: 300 }, secondary: null },
    })
  })
})

describe('limitExceeded', () => {
  it('accepts the bare string and the keyed object, and nothing else', () => {
    expect(limitExceeded({ codex_error_info: 'usage_limit_exceeded' })).toBe(true)
    expect(limitExceeded({ codex_error_info: { usage_limit_exceeded: null } })).toBe(true)
    expect(limitExceeded({ codex_error_info: 'context_window_exceeded' })).toBe(false)
    expect(limitExceeded({ message: 'usage_limit_exceeded' })).toBe(false)
    expect(limitExceeded(null)).toBe(false)
    expect(limitExceeded('usage_limit_exceeded')).toBe(false)
  })
})

/* ------------------------------------------------------------------ scan -- */

describe('scanCodexLines', () => {
  it('finds the newest reading in a whole rollout, past premium lines and unknown events', () => {
    const answer = scanCodexLines(codexFixtureLines('rollout-mixed.jsonl'))
    expect(answer.hitAt).toBeNull()
    expect(answer.beforeHit).toBeNull()
    expect(answer.reading?.at).toBe(Date.parse('2026-10-02T03:05:02.000Z'))
    expect(answer.reading?.limits.primary).toEqual({
      used_percent: 31,
      window_minutes: 300,
      resets_at: RESET_5H,
    })
  })

  it('skips a final line cut off mid-write', () => {
    const whole = reading(T0 + 60, 50)
    const answer = scanCodexLines([reading(T0, 22), whole.slice(0, whole.length - 9)])
    expect(answer.reading?.limits.primary?.used_percent).toBe(22)
  })

  it('keeps the newest hit and the newest reading at or before it', () => {
    const answer = scanCodexLines([
      reading(T0, 93),
      reading(T0 + 60, 97),
      limitHit(T0 + 62),
      limitHit(T0 + 30),
      reading(T0 + 600, 4),
    ])
    expect(answer.hitAt).toBe(atSec(T0 + 62))
    expect(answer.beforeHit?.limits.primary?.used_percent).toBe(97)
    expect(answer.reading?.limits.primary?.used_percent).toBe(4)
  })

  it('has a hit with nothing before it when the file wrote no reading first', () => {
    const answer = scanCodexLines([premium(T0), limitHit(T0 + 1)])
    expect(answer).toEqual({ reading: null, hitAt: atSec(T0 + 1), beforeHit: null })
  })
})

/* ------------------------------------------------------------------ hits -- */

const readingAt = (sec: number, five: number, week: number, reset5h = RESET_5H): CodexReading => ({
  at: atSec(sec),
  limits: {
    primary: { used_percent: five, window_minutes: 300, resets_at: reset5h },
    secondary: { used_percent: week, window_minutes: 10080, resets_at: RESET_7D },
  },
})

describe('hitOf', () => {
  it('names the fuller window of the reading before the hit', () => {
    expect(hitOf(readingAt(T0, 97, 52), atSec(T0 + 2))).toEqual({
      windowMinutes: 300,
      resetsAt: RESET_5H,
    })
    expect(hitOf(readingAt(T0, 30, 99), atSec(T0 + 2))).toEqual({
      windowMinutes: 10080,
      resetsAt: RESET_7D,
    })
  })

  it('caps a reset at one window length past the hit', () => {
    expect(hitOf(readingAt(T0, 97, 40, RESET_5H * 1000), atSec(T0 + 2))).toEqual({
      windowMinutes: 300,
      resetsAt: T0 + 2 + 300 * 60,
    })
  })

  it('has no hit without a reading, or without a whole window in it', () => {
    expect(hitOf(null, atSec(T0))).toBeNull()
    expect(
      hitOf(
        { at: atSec(T0), limits: { primary: { used_percent: 99 }, secondary: null } },
        atSec(T0),
      ),
    ).toBeNull()
  })
})

describe('shutUntil', () => {
  it('keeps the latest reset for each window', () => {
    const shut = shutUntil([
      { windowMinutes: 300, resetsAt: 10 },
      { windowMinutes: 300, resetsAt: 30 },
      { windowMinutes: 10080, resetsAt: 20 },
    ])
    expect([...shut]).toEqual([
      [300, 30],
      [10080, 20],
    ])
  })
})

describe('printOf', () => {
  it('is unavailable without a reading, with the reason it was given', () => {
    expect(printOf(null, new Map(), now(T0), 'nothing here')).toEqual({
      kind: 'unavailable',
      why: 'nothing here',
    })
  })

  it('marks a window reset once its resets_at has passed', () => {
    const print = printOf(readingAt(T0, 50, 40), new Map(), now(RESET_5H))
    expect(print).toEqual({
      kind: 'read',
      readAt: atSec(T0),
      windows: [
        { used_percent: 50, window_minutes: 300, resets_at: RESET_5H, reset: true },
        { used_percent: 40, window_minutes: 10080, resets_at: RESET_7D, reset: false },
      ],
    })
  })

  it('pins a shut window at 100 until the hit resets, and keeps a figure past it', () => {
    const shut = new Map([[300, RESET_5H]])
    const pinned = printOf(readingAt(T0, 12, 40), shut, now(T0 + 60))
    expect(pinned.kind === 'read' ? pinned.windows[0] : null).toEqual({
      used_percent: 100,
      window_minutes: 300,
      resets_at: RESET_5H,
      reset: false,
    })
    const over = printOf(readingAt(T0, 104, 40), shut, now(T0 + 60))
    expect(over.kind === 'read' ? over.windows[0]?.used_percent : null).toBe(104)
  })
})

/* ------------------------------------------------------------------ tail -- */

describe('readCodexTail', () => {
  it('reads 256 KiB first and doubles until it holds a reading', async () => {
    const memory = memoryFiles()
    /** About 1.1 MiB of chatter after the only reading. */
    const tail = Array.from({ length: 4000 }, (_, i) => chatter(T0 + 10 + i))
    memory.put('rollout-long.jsonl', [reading(T0, 70), ...tail], T0 + 4000)
    const size = (await memory.files.rollouts())[0]?.size ?? 0
    expect(size).toBeGreaterThan(4 * FIRST_CHUNK)

    const answer = await readCodexTail(memory.files, 'rollout-long.jsonl', size)

    expect(answer?.reading?.limits.primary?.used_percent).toBe(70)
    expect(memory.reads.map((r) => size - r.start)).toEqual([
      FIRST_CHUNK,
      2 * FIRST_CHUNK,
      4 * FIRST_CHUNK,
      size,
    ])
    expect(memory.reads.every((r) => r.end === size)).toBe(true)
  })

  it('drops the fragment a tail starts with, and reads back to the whole line', async () => {
    const memory = memoryFiles()
    const target = reading(T0, 99)
    /** A last line just short of the first chunk, so the first cut lands inside the reading. */
    const filler = 'x'.repeat(FIRST_CHUNK - 20)
    memory.put('rollout-cut.jsonl', [target, filler], T0 + 1)
    const size = (await memory.files.rollouts())[0]?.size ?? 0
    expect(size - FIRST_CHUNK).toBeGreaterThan(0)
    expect(size - FIRST_CHUNK).toBeLessThan(target.length)

    const answer = await readCodexTail(memory.files, 'rollout-cut.jsonl', size)

    /** The first read cut the reading in two and dropped it; the second read found it whole. */
    expect(memory.reads.map((r) => r.start)).toEqual([size - FIRST_CHUNK, 0])
    expect(answer?.reading?.limits.primary?.used_percent).toBe(99)
  })

  it('answers null when the file cannot be read', async () => {
    const memory = memoryFiles()
    expect(await readCodexTail(memory.files, 'rollout-gone.jsonl', 100)).toBeNull()
  })
})

/* ---------------------------------------------------------------- reader -- */

describe('codexSessionsReader, over files in memory', () => {
  it('does not read a file again while its mtime and size hold', async () => {
    const memory = memoryFiles()
    memory.put('a/rollout-a.jsonl', [reading(T0, 22)], T0)
    const read = codexSessionsReader(memory.files)

    await read(now(T0 + 10))
    await read(now(T0 + 20))
    expect(memory.reads.length).toBe(1)

    memory.put('a/rollout-a.jsonl', [reading(T0, 22), reading(T0 + 30, 25)], T0 + 30)
    const print = await read(now(T0 + 40))
    expect(memory.reads.length).toBe(2)
    expect(print.kind === 'read' ? print.windows[0]?.used_percent : null).toBe(25)
  })

  it('does not open a file last written more than five minutes before the newest reading', async () => {
    const memory = memoryFiles()
    memory.put('rollout-new.jsonl', [reading(T0 + 600, 40)], T0 + 600)
    memory.put('rollout-near.jsonl', [reading(T0 + 300, 10)], T0 + 301)
    memory.put('rollout-old.jsonl', [reading(T0, 5)], T0)

    await codexSessionsReader(memory.files)(now(T0 + 700))

    expect(memory.reads.map((r) => r.path)).toEqual(['rollout-new.jsonl', 'rollout-near.jsonl'])
  })

  it('remembers a hit after its file is gone from the folder', async () => {
    const memory = memoryFiles()
    memory.put('rollout-burn.jsonl', [reading(T0, 97), limitHit(T0 + 2)], T0 + 2)
    const read = codexSessionsReader(memory.files)
    await read(now(T0 + 30))

    memory.drop('rollout-burn.jsonl')
    memory.put('rollout-later.jsonl', [reading(T0 + 600, 60)], T0 + 600)
    const print = await read(now(T0 + 700))

    expect(print.kind === 'read' ? print.windows[0]?.used_percent : null).toBe(100)
  })

  it('says why it has no reading', async () => {
    const empty = memoryFiles()
    expect(await codexSessionsReader(empty.files)(now(T0))).toEqual({
      kind: 'unavailable',
      why: 'no rollout files in the sessions folder',
    })

    const quiet = memoryFiles()
    quiet.put('rollout-quiet.jsonl', [premium(T0), chatter(T0 + 1)], T0 + 1)
    expect(await codexSessionsReader(quiet.files)(now(T0 + 10))).toEqual({
      kind: 'unavailable',
      why: 'no session carries a windowed reading',
    })
  })
})

describe('isRolloutName', () => {
  it('takes rollout-*.jsonl and nothing else', () => {
    expect(isRolloutName('rollout-2026-10-02T03-00-00-00000000.jsonl')).toBe(true)
    expect(isRolloutName('rollout-a.json')).toBe(false)
    expect(isRolloutName('history.jsonl')).toBe(false)
  })
})
