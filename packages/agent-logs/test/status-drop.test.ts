import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { instant, overdrawnBy, spentShare } from '../src/primitives.js'
import type { StatusDrop } from '../src/status-drop.js'
import { dropKeyOfName, dropOf, splitDropKey } from '../src/status-drop.js'

/**
 * The seven files read out of a live `~/.claude/statusline` on 4 September,
 * with every path, session name and repository in them replaced. Every figure,
 * every reset and the shape of the payload are the account's own.
 *
 * Four panes were working (`wE5`, `wE8`, `wE9`, `wEA`) and wrote a `five_hour`
 * block and a weekly figure of 1 and 6. Three had been idle for hours (`wDT`,
 * `wDV`, `wDZ`) and wrote no `five_hour` block and weekly figures of 36, 37 and * 38. Same account, same `resets_at`, a thirty-six-point spread.
 *
 * `week-reading-from-the-drop.test.ts` in `helm-core` also fed these drops
 * through `status-line.ts` and `weekReading`. Those stay behind. This file keeps
 * what it asserted about `dropOf` alone.
 */
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../fixtures/statusline')

/** Tuesday 8 September 2026, 05:00: the reset every one of the seven agreed on. */
const WEEK_RESETS = instant(1_788_858_000_000)

const AT = instant(1_788_500_000_000)

/** One pane's payload, in the shape the four working panes wrote on 4 September. */
const LIVE = {
  rate_limits: {
    five_hour: { used_percentage: 11, resets_at: 1_788_589_800 },
    seven_day: { used_percentage: 4, resets_at: 1_788_858_000 },
  },
}

const read = (raw: unknown): StatusDrop | null => dropOf(JSON.stringify(raw), AT)

/** The seven fixtures, parsed with `dropOf`, by file key. */
const fixtureDrops = (): ReadonlyMap<string, StatusDrop> => {
  const drops = new Map<string, StatusDrop>()
  for (const name of readdirSync(FIXTURES)) {
    const key = dropKeyOfName(name)
    if (key === null) continue
    const drop = dropOf(readFileSync(join(FIXTURES, name), 'utf8'), AT)
    if (drop !== null) drops.set(key, drop)
  }
  return drops
}

/* ------------------------------------------------------------ the name -- */

describe('the file name is the key, because the payload holds none', () => {
  it('strips the extension to get the key', () => {
    expect(dropKeyOfName('w4R-p1.json')).toBe('w4R-p1')
    expect(dropKeyOfName('session-bd01576d-5634-44c7-a7cf-8da5f7e8da49.json')).toBe(
      'session-bd01576d-5634-44c7-a7cf-8da5f7e8da49',
    )
  })

  it('is no key without the extension, or with nothing before it', () => {
    expect(dropKeyOfName('w4R-p1')).toBeNull()
    expect(dropKeyOfName('.json')).toBeNull()
    expect(dropKeyOfName('w4R-p1.json.bak')).toBeNull()
  })

  it('splits a pane key at its one dash', () => {
    expect(splitDropKey('w4R-p1')).toEqual({ left: 'w4R', right: 'p1' })
  })

  it('reads a single-character workspace the same way', () => {
    expect(splitDropKey('w1-p1')).toEqual({ left: 'w1', right: 'p1' })
  })

  /**
   * The writer falls back to the session id where there is no pane, and a uuid
   * has four dashes in it. Read as a pane that would be `session` with a uuid
   * for a window.
   */
  it('refuses a session-keyed name rather than inventing a pane out of a uuid', () => {
    expect(splitDropKey('session-bd01576d-5634-44c7-a7cf-8da5f7e8da49')).toBeNull()
  })

  it('refuses a key with no dash in it at all', () => {
    expect(splitDropKey('everything')).toBeNull()
  })

  it('refuses a key with nothing on one side of the dash', () => {
    expect(splitDropKey('-p1')).toBeNull()
    expect(splitDropKey('w4R-')).toBeNull()
  })
})

/* --------------------------------------------------- the seven of 4 Sep -- */

describe('the seven payloads of 4 September', () => {
  it('parses all seven', () => {
    expect([...fixtureDrops().keys()].sort()).toEqual([
      'wDT-p1',
      'wDV-p1',
      'wDZ-p1',
      'wE5-p1',
      'wE8-p1',
      'wE9-p1',
      'wEA-p1',
    ])
  })

  it('calls a pane live when it wrote a five-hour block: 4 live', () => {
    const live = [...fixtureDrops()].filter(([, d]) => d.live).map(([key]) => key)
    expect(live.sort()).toEqual(['wE5-p1', 'wE8-p1', 'wE9-p1', 'wEA-p1'])
    expect(live).toHaveLength(4)
  })

  /** An idle pane repaints a copy of its last payload, and the copy has none. */
  it('calls a pane idle when it wrote none, and still reads its weekly figure: 3 idle', () => {
    const idle = [...fixtureDrops()].filter(([, d]) => !d.live)
    expect(idle.map(([key]) => key).sort()).toEqual(['wDT-p1', 'wDV-p1', 'wDZ-p1'])
    expect(idle).toHaveLength(3)
    expect(idle.every(([, d]) => d.five === null)).toBe(true)
    expect(idle.every(([, d]) => d.week !== null)).toBe(true)
  })

  it('reads the five-hour figure and its reset off a live pane', () => {
    expect(fixtureDrops().get('wE9-p1')).toMatchObject({
      live: true,
      five: { used: spentShare(12.000000000000002), resetAt: instant(1_788_589_800_000) },
    })
  })

  /**
   * The forty-seven points that made this milestone. The working panes were at
   * 2 and 4; the panes nobody had spoken to since the afternoon were at 36, 37
   * and 38, and a scrape cannot tell the two apart.
   */
  it('holds the spread the scrape could not resolve', () => {
    const drops = fixtureDrops()
    const week = (key: string): number => drops.get(key)?.week?.used ?? -1
    expect([week('wE5-p1'), week('wE8-p1'), week('wE9-p1'), week('wEA-p1')]).toEqual([
      2, 4, 4, 4,
    ])
    expect([week('wDT-p1'), week('wDV-p1'), week('wDZ-p1')]).toEqual([36, 37, 38])
  })

  /** The part of the old week-reading test that needs no `weekReading`. */
  it('has a highest live weekly figure of 4 against a highest idle figure of 38', () => {
    const drops = [...fixtureDrops().values()]
    const top = (live: boolean): number =>
      Math.max(...drops.filter((d) => d.live === live).map((d) => d.week?.used ?? -1))
    expect(top(true)).toBe(4)
    expect(top(false)).toBe(38)
  })

  it('agrees on one weekly reset across all seven, live and idle alike', () => {
    const drops = [...fixtureDrops().values()]
    expect(drops).toHaveLength(7)
    expect(drops.map((d) => d.week?.resetAt)).toEqual(drops.map(() => WEEK_RESETS))
  })

  /**
   * The payload states its resets in seconds and an `Instant` is milliseconds.
   * Applying the thousand in the wrong direction reads as a reset in 1970.
   */
  it('reads a reset as seconds and carries it as milliseconds', () => {
    expect(fixtureDrops().get('wDT-p1')).toMatchObject({ week: { resetAt: WEEK_RESETS } })
    expect(WEEK_RESETS / 1000).toBe(1_788_858_000)
  })

  it('stamps every drop with the instant the caller passed', () => {
    expect([...fixtureDrops().values()].every((d) => d.writtenAt === AT)).toBe(true)
  })
})

/* -------------------------------------------------------- over 100 -- */

describe('a plan spent past its whole is a reading, not an error', () => {
  /**
   * Orrery's window parse, taken over the old `Percent` one. The old code
   * dropped any figure above 100 as a payload that had changed shape, which
   * turned an overspent account into a blank.
   */
  it('keeps a figure above 100 as it was written', () => {
    const over = { rate_limits: { seven_day: { used_percentage: 140, resets_at: 1_788_858_000 } } }
    const drop = read(over)
    expect(drop?.week?.used).toBe(spentShare(140))
    expect(drop?.week?.used).toBeGreaterThan(100)
    expect(drop?.week?.resetAt).toBe(WEEK_RESETS)
    expect(overdrawnBy(drop?.week?.used ?? spentShare(0))).toBe(40)
  })

  it('keeps a five-hour figure above 100 and still calls the pane live', () => {
    const over = { rate_limits: { five_hour: { used_percentage: 105.5 } } }
    expect(read(over)).toMatchObject({ live: true, five: { used: spentShare(105.5) } })
  })

  it('keeps a figure of exactly 100 and a figure of 0', () => {
    const edge = {
      rate_limits: { five_hour: { used_percentage: 0 }, seven_day: { used_percentage: 100 } },
    }
    expect(read(edge)).toMatchObject({
      five: { used: spentShare(0) },
      week: { used: spentShare(100) },
    })
  })
})

/* --------------------------------------------------- what it will not do -- */

describe('a payload it cannot read is no drop, or a drop with no window', () => {
  it('skips text that is not JSON', () => {
    expect(dropOf('not json at all', AT)).toBeNull()
    expect(dropOf('{ half a paylo', AT)).toBeNull()
  })

  it('skips JSON that is not an object', () => {
    expect(dropOf('[1,2]', AT)).toBeNull()
    expect(dropOf('"text"', AT)).toBeNull()
    expect(dropOf('null', AT)).toBeNull()
  })

  it('skips a payload with no rate limits in it', () => {
    expect(read({ session_id: 'x' })).toBeNull()
    expect(read({ rate_limits: 'none' })).toBeNull()
  })

  it('takes no negative figure: nothing is spent below nothing', () => {
    const wild = { rate_limits: { seven_day: { used_percentage: -3, resets_at: 1 } } }
    expect(read(wild)).toMatchObject({ live: false, week: null })
  })

  it('takes no figure that is not a number', () => {
    const wrong = { rate_limits: { seven_day: { used_percentage: '6' } } }
    expect(read(wrong)).toMatchObject({ week: null })
  })

  /**
   * `live` is the block's presence and `five` is what could be read out of it.
   * They are separate answers on purpose, and a block with an unreadable figure
   * in it is where they part.
   */
  it('reports a five-hour block it cannot read as present and empty', () => {
    const odd = { rate_limits: { five_hour: { used_percentage: null } } }
    expect(read(odd)).toMatchObject({ live: true, five: null })
  })

  it('reports an empty `rate_limits` object as a drop that is idle with no windows', () => {
    expect(read({ rate_limits: {} })).toEqual({
      live: false,
      writtenAt: AT,
      five: null,
      week: null,
    })
  })

  /** A window that named no reset is *nobody read one*, not *there is none*. */
  it('carries a figure whose reset the payload left out', () => {
    const bare = { rate_limits: { seven_day: { used_percentage: 4 } } }
    expect(read(bare)).toMatchObject({ week: { used: spentShare(4), resetAt: null } })
  })

  it('leaves the reset null when it is not a finite number', () => {
    const text = { rate_limits: { seven_day: { used_percentage: 4, resets_at: '1788858000' } } }
    expect(read(text)?.week?.resetAt).toBeNull()
    const huge = '{"rate_limits":{"seven_day":{"used_percentage":4,"resets_at":1e308}}}'
    expect(dropOf(huge, AT)?.week).toEqual({ used: spentShare(4), resetAt: null })
  })

  it('reads a live payload from the shape the four working panes wrote', () => {
    expect(read(LIVE)).toEqual({
      live: true,
      writtenAt: AT,
      five: { used: spentShare(11), resetAt: instant(1_788_589_800_000) },
      week: { used: spentShare(4), resetAt: WEEK_RESETS },
    })
  })
})
