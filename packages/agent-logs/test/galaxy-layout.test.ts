import { describe, expect, it } from 'vitest'

import type { GalaxySlot, NewGalaxy } from '../src/galaxy-layout.js'
import { GALAXY_GAP, galaxyRadius, placeGalaxies, reserveOf } from '../src/galaxy-layout.js'

/** A spread of project sizes like a real profile's: a few large, many small. */
const SET: readonly NewGalaxy<string>[] = Array.from({ length: 40 }, (_, i) => ({
  id: `p-${String(i).padStart(2, '0')}`,
  firstSeen: 1_700_000_000_000 + ((i * 7919) % 40) * 3_600_000,
  runs: [1, 2, 3, 5, 8, 13, 40, 120, 300][i % 9] ?? 1,
}))

const shuffled = <T>(xs: readonly T[], seed: number): T[] => {
  const out = [...xs]
  let s = seed
  for (let i = out.length - 1; i > 0; i -= 1) {
    s = (s * 1_103_515_245 + 12_345) % 2 ** 31
    const j = s % (i + 1)
    const a = out[i]
    const b = out[j]
    if (a === undefined || b === undefined) continue
    out[i] = b
    out[j] = a
  }
  return out
}

/** The smallest gap between two reserves; negative when two overlap. */
function smallestGap(slots: ReadonlyMap<string, GalaxySlot>, runs: ReadonlyMap<string, number>): number {
  let least = Number.POSITIVE_INFINITY
  const all = [...slots]
  for (let i = 0; i < all.length; i += 1) {
    for (let j = i + 1; j < all.length; j += 1) {
      const [a, sa] = all[i] ?? ['', { x: 0, y: 0 }]
      const [b, sb] = all[j] ?? ['', { x: 0, y: 0 }]
      const d = Math.hypot(sa.x - sb.x, sa.y - sb.y) - reserveOf(runs.get(a) ?? 1) - reserveOf(runs.get(b) ?? 1)
      least = Math.min(least, d)
    }
  }
  return least
}

describe('placeGalaxies', () => {
  it('gives the same centers to the same set in any order', () => {
    const first = placeGalaxies([], SET)
    for (const seed of [1, 2, 3]) expect(placeGalaxies([], shuffled(SET, seed))).toEqual(first)
  })

  it('puts the first-seen project at the origin and keeps every reserve apart by the gap', () => {
    const slots = placeGalaxies([], SET)
    const earliest = [...SET].sort((a, b) => a.firstSeen - b.firstSeen || (a.id < b.id ? -1 : 1))[0]
    expect(slots.get(earliest?.id ?? '')).toEqual({ x: 0, y: 0 })
    const runs = new Map(SET.map((g) => [g.id, g.runs]))
    expect(smallestGap(slots, runs)).toBeGreaterThanOrEqual(GALAXY_GAP - 0.02)
    // Hulls at today's runs are further apart still.
    for (const [a, sa] of slots) {
      for (const [b, sb] of slots) {
        if (a >= b) continue
        expect(Math.hypot(sa.x - sb.x, sa.y - sb.y)).toBeGreaterThan(galaxyRadius(runs.get(a) ?? 1) + galaxyRadius(runs.get(b) ?? 1))
      }
    }
  })

  it('adds a project without moving any other, clear of all of them', () => {
    const before = placeGalaxies([], SET)
    const runs = new Map(SET.map((g) => [g.id, g.runs]))
    const added = placeGalaxies<string>(
      [...before].map(([id, slot]) => ({ slot, runs: runs.get(id) ?? 1 })),
      [{ id: 'new', firstSeen: 1_800_000_000_000, runs: 50 }],
    )
    expect([...added.keys()]).toEqual(['new'])
    const all = new Map([...before, ...added])
    expect(smallestGap(all, new Map([...runs, ['new', 50]]))).toBeGreaterThanOrEqual(GALAXY_GAP - 0.02)
  })

  it('keeps a removed project’s slot, so no other moves and its place can only be reused by a newcomer', () => {
    const before = placeGalaxies([], SET)
    const gone = SET[3]?.id ?? ''
    const runs = new Map(SET.map((g) => [g.id, g.runs]))
    runs.set(gone, 0)
    // The index keeps `gone`'s slot at 0 runs; a newcomer is placed around everything.
    const again = placeGalaxies<string>(
      [...before].map(([id, slot]) => ({ slot, runs: runs.get(id) ?? 0 })),
      [{ id: 'later', firstSeen: 1_800_000_000_000, runs: 1 }],
    )
    expect(again.has(gone)).toBe(false)
    expect(again.get('later')).toBeDefined()
  })

  it('keeps centers to a hundredth, so a saved field reads back exactly', () => {
    for (const slot of placeGalaxies([], SET).values()) {
      expect(Math.round(slot.x * 100) / 100).toBe(slot.x)
      expect(JSON.parse(JSON.stringify(slot))).toEqual(slot)
    }
  })

  it('places 1,000 projects in well under a second of processor time', () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({ id: `q${String(i)}`, firstSeen: i, runs: (i % 17) + 1 }))
    // Processor time, not the wall clock: a busy machine makes this wait for a core, and the
    // wait is not the layout's. The best of three drops a pass that paid for a collection.
    const spent = Array.from({ length: 3 }, () => {
      const start = process.cpuUsage()
      expect(placeGalaxies([], many).size).toBe(1000)
      const used = process.cpuUsage(start)
      return (used.user + used.system) / 1000
    })
    expect(Math.min(...spent)).toBeLessThan(1000)
  })
})
