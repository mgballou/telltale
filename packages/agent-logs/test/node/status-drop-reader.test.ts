import { mkdtemp, mkdir, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { instant, spentShare } from '../../src/primitives.js'
import { readStatusDrop } from '../../src/node/status-drop-reader.js'
import type { KeyedStatusDrop } from '../../src/status-drop.js'

/** The seven scrubbed files of 4 September. See `../status-drop.test.ts`. */
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../../fixtures/statusline')

/** Tuesday 8 September 2026, 05:00: the reset every one of the seven agreed on. */
const WEEK_RESETS = instant(1_788_858_000_000)

const NOW = instant(1_788_600_000_000)

/** One pane's payload, in the shape the four working panes wrote on 4 September. */
const LIVE = {
  rate_limits: {
    five_hour: { used_percentage: 11, resets_at: 1_788_589_800 },
    seven_day: { used_percentage: 4, resets_at: 1_788_858_000 },
  },
}

const scratch = (): Promise<string> => mkdtemp(join(tmpdir(), 'status-drop-'))

const byKey = async (dir: string, now = NOW): Promise<Map<string, KeyedStatusDrop>> => {
  const drops = await readStatusDrop(dir, now)
  return new Map(drops.map((d) => [d.key, d]))
}

/* --------------------------------------------------- the seven of 4 Sep -- */

describe('the seven payloads of 4 September, read from a folder', () => {
  it('reads one drop per file, keyed by the file name', async () => {
    const drops = await readStatusDrop(FIXTURES, NOW)
    expect(drops.map((d) => d.key).sort()).toEqual([
      'wDT-p1',
      'wDV-p1',
      'wDZ-p1',
      'wE5-p1',
      'wE8-p1',
      'wE9-p1',
      'wEA-p1',
    ])
  })

  it('finds 4 live and 3 idle', async () => {
    const drops = await readStatusDrop(FIXTURES, NOW)
    const live = drops.filter((d) => d.live).map((d) => d.key)
    const idle = drops.filter((d) => !d.live).map((d) => d.key)
    expect(live.sort()).toEqual(['wE5-p1', 'wE8-p1', 'wE9-p1', 'wEA-p1'])
    expect(idle.sort()).toEqual(['wDT-p1', 'wDV-p1', 'wDZ-p1'])
    expect(`${String(live.length)} live, ${String(idle.length)} idle`).toBe('4 live, 3 idle')
  })

  /** An idle pane repaints a copy of its last payload, and the copy has none. */
  it('reads no five-hour window off an idle pane, and still its weekly figure', async () => {
    const drops = await readStatusDrop(FIXTURES, NOW)
    const idle = drops.filter((d) => !d.live)
    expect(idle.every((d) => d.five === null)).toBe(true)
    expect(idle.map((d) => d.week?.used)).toEqual(
      expect.arrayContaining([spentShare(36), spentShare(37), spentShare(38)]),
    )
  })

  it('reads the five-hour figure and its reset off a live pane', async () => {
    expect((await byKey(FIXTURES)).get('wE9-p1')).toMatchObject({
      live: true,
      five: { used: spentShare(12.000000000000002), resetAt: instant(1_788_589_800_000) },
    })
  })

  it('agrees on one weekly reset across all seven', async () => {
    const drops = await readStatusDrop(FIXTURES, NOW)
    expect(drops).toHaveLength(7)
    expect(drops.map((d) => d.week?.resetAt)).toEqual(drops.map(() => WEEK_RESETS))
  })

  it('stamps every drop at or before the read', async () => {
    const drops = await readStatusDrop(FIXTURES, NOW)
    expect(drops.every((d) => d.writtenAt <= NOW)).toBe(true)
  })
})

/* ----------------------------------------------------------- freshness -- */

describe('a drop is stamped by the file, and never by anything inside it', () => {
  it('takes the file’s modification time', async () => {
    const dir = await scratch()
    const written = instant(1_788_500_000_000)
    await writeFile(join(dir, 'w4R-p1.json'), JSON.stringify(LIVE))
    await utimes(join(dir, 'w4R-p1.json'), written / 1000, written / 1000)

    const drops = await readStatusDrop(dir, NOW)
    expect(drops[0]?.writtenAt).toBe(written)
  })

  /** Nothing can have been written after it was read. The reader's clock wins. */
  it('clamps a stamp from the future to the instant it was read at', async () => {
    const dir = await scratch()
    const ahead = NOW + 3_600_000
    await writeFile(join(dir, 'w4R-p1.json'), JSON.stringify(LIVE))
    await utimes(join(dir, 'w4R-p1.json'), ahead / 1000, ahead / 1000)

    const drops = await readStatusDrop(dir, NOW)
    expect(drops[0]?.writtenAt).toBe(NOW)
  })
})

/* ---------------------------------------------------------- the keys -- */

describe('every .json file is a drop, keyed by its name', () => {
  /**
   * The old reader skipped a session-keyed file, because it had no pane to name.
   * A drop is keyed by session or source now, so it comes back with its key.
   */
  it('reads a session-keyed file as well as a pane-keyed one', async () => {
    const dir = await scratch()
    const session = 'session-bd01576d-5634-44c7-a7cf-8da5f7e8da49'
    await writeFile(join(dir, `${session}.json`), JSON.stringify(LIVE))
    await writeFile(join(dir, 'w4R-p1.json'), JSON.stringify(LIVE))

    const keys = (await readStatusDrop(dir, NOW)).map((d) => d.key).sort()
    expect(keys).toEqual(['w4R-p1', session].sort())
  })

  it('reads a payload past 100 and keeps it', async () => {
    const dir = await scratch()
    const over = { rate_limits: { seven_day: { used_percentage: 112, resets_at: 1_788_858_000 } } }
    await writeFile(join(dir, 'w9-p1.json'), JSON.stringify(over))

    expect((await byKey(dir)).get('w9-p1')?.week?.used).toBe(spentShare(112))
  })

  it('ignores a file that is not .json', async () => {
    const dir = await scratch()
    await writeFile(join(dir, 'w4R-p1.json.tmp'), JSON.stringify(LIVE))
    await writeFile(join(dir, 'notes.txt'), 'not a drop')
    expect(await readStatusDrop(dir, NOW)).toEqual([])
  })
})

/* --------------------------------------------------- what it will not do -- */

describe('a payload it cannot read does not stop the sweep', () => {
  it('is no payloads at all when the directory is not there', async () => {
    expect(await readStatusDrop(join(tmpdir(), 'no-such-drop-directory-9f2a'), NOW)).toEqual([])
  })

  it('is no payloads at all for an empty directory', async () => {
    expect(await readStatusDrop(await scratch(), NOW)).toEqual([])
  })

  it('skips one file without dropping the rest of the sweep', async () => {
    const dir = await scratch()
    await writeFile(join(dir, 'w4R-p1.json'), '{ half a paylo')
    await writeFile(join(dir, 'w4S-p1.json'), JSON.stringify(LIVE))

    const drops = await readStatusDrop(dir, NOW)
    expect(drops.map((d) => d.key)).toEqual(['w4S-p1'])
  })

  it('skips an entry named like a drop that is a directory', async () => {
    const dir = await scratch()
    await mkdir(join(dir, 'w4R-p1.json'))
    await writeFile(join(dir, 'w4S-p1.json'), JSON.stringify(LIVE))

    const drops = await readStatusDrop(dir, NOW)
    expect(drops.map((d) => d.key)).toEqual(['w4S-p1'])
  })
})
