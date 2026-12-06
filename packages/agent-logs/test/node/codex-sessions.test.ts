/**
 * **The Codex usage reading, read off session files on disk.**
 *
 * Ported from
 * `helm-core/packages/runtime/test/codex-sessions.test.ts`: its twelve
 * reader tests and its two tests of the 3 October night, plus the two tests
 * in `orrery/apps/daemon/test/codex-sessions.test.ts`. They run against
 * real files in a temporary folder, with real mtimes.
 *
 * The 3 October tests asserted `codexPoolReading`, which paces the week
 * against a day share. That is pool policy and stayed behind, so they now
 * assert the reading it was given: the five-hour window shut, then reset,
 * and the week beside it.
 */

import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { CodexUsagePrint } from '../../src/codex-budget.js'
import { codexBudgetOf, codexWeekOf, codexWindowPercent } from '../../src/codex-budget.js'
import { codexSessionsReaderAt } from '../../src/node/codex-sessions.js'
import { instant } from '../../src/primitives.js'
import {
  RESET_5H,
  T0,
  chatter,
  codexFixtureLines,
  iso,
  limitHit,
  now,
  premium,
  reading,
} from '../codex-lines.js'

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agent-logs-codex-sessions-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const session = (name: string, lines: readonly string[], mtimeSec?: number): string => {
  const day = join(dir, '2026', '10', '02')
  mkdirSync(day, { recursive: true })
  const path = join(day, `rollout-${name}.jsonl`)
  writeFileSync(path, `${lines.join('\n')}\n`)
  if (mtimeSec !== undefined) utimesSync(path, mtimeSec, mtimeSec)
  return path
}

const windowOf = (print: CodexUsagePrint, minutes: number) =>
  print.kind === 'read' ? print.windows.find((w) => w.window_minutes === minutes) : undefined
const fiveHour = (print: CodexUsagePrint) => windowOf(print, 300)

describe('codexSessionsReaderAt', () => {
  it('reads the newest windowed reading across sessions, past a premium line with none', async () => {
    session('a', [reading(T0, 22), premium(T0 + 1)], T0 + 1)
    session('b', [reading(T0 + 600, 55), premium(T0 + 601), chatter(T0 + 602)], T0 + 602)

    const print = await codexSessionsReaderAt(dir)(now(T0 + 700))

    expect(fiveHour(print)?.used_percent).toBe(55)
    expect(fiveHour(print)?.resets_at).toBe(RESET_5H)
    expect(codexWindowPercent(print)).toEqual({ kind: 'spent', percent: 55 })
  })

  it('does not open a session file last written well before the newest reading', async () => {
    /** A file that, read, would win, so reading it is what this would show. */
    session('old', [reading(T0 + 900, 5)], T0 - 2 * 86400)
    session('new', [reading(T0 + 600, 40)], T0 + 600)

    const print = await codexSessionsReaderAt(dir)(now(T0 + 700))

    expect(fiveHour(print)?.used_percent).toBe(40)
  })

  it('reads a usage_limit_exceeded turn as its window at 100 until that window resets', async () => {
    session('burn', [reading(T0, 93), reading(T0 + 60, 97), premium(T0 + 61), limitHit(T0 + 62)])
    const read = codexSessionsReaderAt(dir)

    const during = await read(now(T0 + 120))
    expect(fiveHour(during)?.used_percent).toBe(100)
    expect(fiveHour(during)?.reset).toBe(false)
    expect(codexWindowPercent(during)).toEqual({ kind: 'spent', percent: 100 })

    const after = await read(now(RESET_5H + 1))
    expect(fiveHour(after)?.reset).toBe(true)
  })

  it('remembers a limit hit after a newer session buries the file that held it', async () => {
    const read = codexSessionsReaderAt(dir)
    session('burn', codexFixtureLines('hit-and-recovery.jsonl').slice(0, 2), T0 + 2)
    expect(fiveHour(await read(now(T0 + 30)))?.used_percent).toBe(100)

    /** The file is now well behind the newest reading, so it is not read again. */
    utimesSync(join(dir, '2026', '10', '02', 'rollout-burn.jsonl'), T0 - 86400, T0 - 86400)
    session('later', [reading(T0 + 3600, 60)], T0 + 3600)

    expect(fiveHour(await read(now(T0 + 3700)))?.used_percent).toBe(100)
  })

  /**
   * Five of 17 hit files on one machine went on writing readings after their
   * hit. One hit at 22:00:25Z and read 0% on the five-hour window and 52% on
   * the week at 00:26:52Z the next day, past the reset. Read as *the fuller
   * window in the newest reading*, that pinned the week at 100 for 5.8 days.
   */
  it('lets a reading after the hit, in the same session, stand over the hit', async () => {
    session('resumed', [reading(T0, 97, 52), limitHit(T0 + 2), reading(RESET_5H + 60, 0, 52)])

    const print = await codexSessionsReaderAt(dir)(now(RESET_5H + 120))

    expect(fiveHour(print)?.used_percent).toBe(0)
    expect(windowOf(print, 10080)?.used_percent).toBe(52)
    expect(codexWindowPercent(print)).not.toEqual({ kind: 'spent', percent: 100 })
  })

  it('pins the window that was full before the hit, not one a later reading names', async () => {
    const read = codexSessionsReaderAt(dir)
    session('burn', [reading(T0, 97, 52), limitHit(T0 + 2)], T0 + 2)
    session('other', [reading(T0 + 60, 97, 52)], T0 + 60)

    const print = await read(now(T0 + 120))

    expect(fiveHour(print)?.used_percent).toBe(100)
    expect(windowOf(print, 10080)?.used_percent).toBe(52)
  })

  it('takes back a remembered hit once its own session reads past it', async () => {
    const read = codexSessionsReaderAt(dir)
    session('burn', codexFixtureLines('hit-and-recovery.jsonl').slice(0, 2), T0 + 2)
    expect(fiveHour(await read(now(T0 + 30)))?.used_percent).toBe(100)

    session('burn', codexFixtureLines('hit-and-recovery.jsonl'), T0 + 600)

    expect(fiveHour(await read(now(T0 + 700)))?.used_percent).toBe(12)
  })

  it('lets a hit go one window after it, whatever resets_at says', async () => {
    const read = codexSessionsReaderAt(dir)
    /** Epoch milliseconds where seconds belong: read as given, the window never opens. */
    session('burn', codexFixtureLines('millisecond-reset-hit.jsonl'), T0 + 2)
    expect(fiveHour(await read(now(T0 + 30)))?.used_percent).toBe(100)

    expect(fiveHour(await read(now(T0 + 2 + 300 * 60 + 1)))?.used_percent).toBe(97)
  })

  it('keeps a hit from a session that wrote no reading of its own', async () => {
    session('before', codexFixtureLines('reading-before-orphan.jsonl'), T0)
    session('shut', codexFixtureLines('orphan-hit.jsonl'), T0 + 31)

    const print = await codexSessionsReaderAt(dir)(now(T0 + 60))

    expect(fiveHour(print)?.used_percent).toBe(100)
  })

  it('says it has no reading when no session carries a window', async () => {
    session('a', [premium(T0), chatter(T0 + 1)])

    const print = await codexSessionsReaderAt(dir)(now(T0 + 10))

    expect(print).toEqual({ kind: 'unavailable', why: 'no session carries a windowed reading' })
    expect(codexWindowPercent(print).kind).toBe('unavailable')
  })

  it('says it has no reading when the sessions folder does not exist', async () => {
    const print = await codexSessionsReaderAt(join(dir, 'nowhere'))(now(T0))

    expect(print).toEqual({ kind: 'unavailable', why: 'no rollout files in the sessions folder' })
    expect(codexBudgetOf(print).kind).toBe('unavailable')
  })

  it('finds the newest reading behind a tail longer than the first chunk it reads', async () => {
    const tail = Array.from({ length: 3000 }, (_, i) => chatter(T0 + 10 + i))
    session('long', [reading(T0, 70), ...tail])

    const print = await codexSessionsReaderAt(dir)(now(T0 + 4000))

    expect(fiveHour(print)?.used_percent).toBe(70)
  })

  it('reads only files named rollout-*.jsonl', async () => {
    const day = join(dir, '2026', '10', '02')
    mkdirSync(day, { recursive: true })
    writeFileSync(join(day, 'history.jsonl'), `${reading(T0 + 900, 88)}\n`)
    session('real', [reading(T0, 21)], T0)

    const print = await codexSessionsReaderAt(dir)(now(T0 + 1000))

    expect(fiveHour(print)?.used_percent).toBe(21)
  })
})

/** From Orrery's daemon test: the print carries the moment of its reading. */
describe('the print through codexBudgetOf', () => {
  it('reads five-hour and weekly usage from the newest session record, with readAt', async () => {
    const sessions = join(dir, 'sessions', '2026', '11', '02')
    mkdirSync(sessions, { recursive: true })
    writeFileSync(
      join(sessions, 'rollout-new.jsonl'),
      `${JSON.stringify({
        timestamp: '2026-11-02T08:00:00.000Z',
        payload: {
          type: 'token_count',
          rate_limits: {
            primary: { used_percent: 12, window_minutes: 300, resets_at: 1793611200 },
            secondary: { used_percent: 99, window_minutes: 10080, resets_at: 1794216000 },
          },
        },
      })}\n`,
    )

    const print = await codexSessionsReaderAt(join(dir, 'sessions'))(
      instant(Date.UTC(2026, 10, 2, 8, 1)),
    )

    expect(codexBudgetOf(print)).toMatchObject({
      kind: 'spent',
      percent: 99,
      readAt: instant(Date.UTC(2026, 10, 2, 8)),
      week: { kind: 'read', week: 99, weekResetsAt: instant(1794216000 * 1000) },
    })
  })
})

/**
 * **One night: 3 October.** The week reset at 00:21:08 and the run began at
 * 00:20:05, so the night is day 1 of the new week. Three sessions hit the
 * five-hour limit at 00:55 with that window at 99%, resetting 05:21:08, and the
 * week at 16%. At 06:00:20 a row was refused as if the five-hour window were
 * still shut, though it had reset. The figures below are the session file's.
 */
describe('the 3 October night', () => {
  const sec = (h: number, m: number, s = 0) => Date.UTC(2026, 9, 3, 4 + h, m, s) / 1000
  const RESET_5H_OCT3 = sec(5, 21, 8)
  const RESET_7D_OCT3 = sec(0, 21, 8) + 7 * 86400
  const before = JSON.stringify({
    timestamp: iso(sec(0, 55, 15)),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: 99, window_minutes: 300, resets_at: RESET_5H_OCT3 },
        secondary: { used_percent: 16, window_minutes: 10080, resets_at: RESET_7D_OCT3 },
        plan_type: 'plus',
      },
    },
  })
  const night = [before, premium(sec(0, 55, 15)), limitHit(sec(0, 55, 15))]

  it('is shut on the five-hour window until 05:21:08, with the week at 16 beside it', async () => {
    session('oct3', night)
    const read = codexSessionsReaderAt(dir)

    const shut = codexBudgetOf(await read(now(sec(5, 21, 0))))
    expect(shut).toMatchObject({
      kind: 'spent',
      percent: 100,
      week: { kind: 'read', week: 16, weekResetsAt: RESET_7D_OCT3 * 1000 },
    })

    const open = codexBudgetOf(await read(now(sec(6, 0, 20))))
    expect(open).toMatchObject({ kind: 'spent', percent: 16 })
    expect(open.kind === 'spent' ? open.windows.map((w) => [w.window, w.live]) : []).toEqual([
      ['5h', false],
      ['7d', true],
    ])
  })

  it('reads the week alone once the five-hour window has reset', async () => {
    session('oct3', night)
    const print = await codexSessionsReaderAt(dir)(now(sec(6, 0, 20)))
    expect(codexWindowPercent(print)).toEqual({ kind: 'spent', percent: 16 })
    expect(codexWeekOf(print)).toEqual({
      kind: 'read',
      week: 16,
      weekResetsAt: RESET_7D_OCT3 * 1000,
    })
  })
})
