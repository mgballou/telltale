// RendererCore's pure parts. The real check is
// `node scripts/app-check.mjs canvas-bench` against the built Windows app.

import { describe, expect, it } from 'vitest'

import {
  ArcBuckets,
  HitGrid,
  alphaStep,
  cameraAt,
  easeInOutCubic,
  fitBox,
  flyTo,
  hitReachPx,
  restingFade,
  retarget,
  stepFade,
  toScreen,
  toWorld,
  zoomAt,
} from '../src/canvas'
import type { Camera2D, FadeState } from '../src/canvas'
import { BENCH_PHASES, BENCH_RUN_COUNTS } from '../src/routes/canvas-bench-ids'
import { generateBenchData } from '../src/routes/canvas-bench-data'

describe('easeInOutCubic', () => {
  it('starts at 0, ends at 1 and passes 0.5 at the midpoint', () => {
    expect(easeInOutCubic(0)).toBe(0)
    expect(easeInOutCubic(1)).toBe(1)
    expect(easeInOutCubic(0.5)).toBe(0.5)
  })

  it('is 4t^3 in the first half and mirrors it in the second', () => {
    expect(easeInOutCubic(0.25)).toBeCloseTo(0.0625, 12)
    for (const t of [0.1, 0.2, 0.3, 0.4]) expect(easeInOutCubic(t) + easeInOutCubic(1 - t)).toBeCloseTo(1, 12)
  })

  it('clamps outside [0, 1]', () => {
    expect(easeInOutCubic(-1)).toBe(0)
    expect(easeInOutCubic(2)).toBe(1)
  })
})

describe('flyTo', () => {
  const from: Camera2D = { x: 0, y: 0, s: 1 }
  const to: Camera2D = { x: 100, y: -40, s: 100 }

  it('moves the scale in log space and x and y linearly in the eased time', () => {
    const anim = flyTo(from, to, 1000, 300)
    if (anim === null) throw new Error('no animation')
    const mid = cameraAt(anim, 1150)
    // Halfway in log space from 1 to 100 is 10, not the linear 50.5.
    expect(mid.camera.s).toBeCloseTo(10, 10)
    expect(mid.camera.x).toBeCloseTo(50, 10)
    expect(mid.camera.y).toBeCloseTo(-20, 10)
    expect(mid.done).toBe(false)
    for (const ms of [0, 30, 75, 150, 210, 299]) {
      const k = easeInOutCubic(ms / 300)
      const at = cameraAt(anim, 1000 + ms).camera
      expect(Math.log(at.s)).toBeCloseTo(k * Math.log(100), 10)
      expect(at.x).toBeCloseTo(100 * k, 10)
    }
  })

  it('lands exactly on the target and says so', () => {
    const anim = flyTo(from, to, 0)
    if (anim === null) throw new Error('no animation')
    expect(anim.durationMs).toBe(300)
    expect(cameraAt(anim, 300)).toEqual({ camera: to, done: true })
    expect(cameraAt(anim, 5000)).toEqual({ camera: to, done: true })
  })

  it('keeps its own copies of both cameras', () => {
    const start = { ...from }
    const anim = flyTo(start, to, 0)
    start.s = 7
    expect(anim?.from.s).toBe(1)
  })

  it('lands a zero-duration move even on a frame stamped before the move started', () => {
    const anim = flyTo(from, to, 1000, 0)
    if (anim === null) throw new Error('no animation')
    expect(cameraAt(anim, 999)).toEqual({ camera: to, done: true })
  })

  it('refuses unusable cameras and invalid durations', () => {
    expect(flyTo(from, { x: 0, y: 0, s: 0 }, 0)).toBeNull()
    expect(flyTo({ x: 0, y: 0, s: -1 }, to, 0)).toBeNull()
    expect(flyTo(from, { x: Number.NaN, y: 0, s: 1 }, 0)).toBeNull()
    expect(flyTo(from, { x: 0, y: 0, s: Number.POSITIVE_INFINITY }, 0)).toBeNull()
    expect(flyTo(from, to, 0, -1)).toBeNull()
    expect(flyTo(from, to, 0, Number.POSITIVE_INFINITY)).toBeNull()
  })
})

describe('camera helpers', () => {
  const viewport = { width: 800, height: 600 }

  it('maps world to screen and back', () => {
    const camera = { x: 30, y: -10, s: 2.5 }
    const screen = toScreen(camera, viewport, 42, 17)
    const world = toWorld(camera, viewport, screen.x, screen.y)
    expect(world.x).toBeCloseTo(42, 10)
    expect(world.y).toBeCloseTo(17, 10)
    expect(toScreen(camera, viewport, 30, -10)).toEqual({ x: 400, y: 300 })
  })

  it('has no fit for a 0 x 0 viewport', () => {
    expect(fitBox(0, 0, 100, 100, { width: 0, height: 0 })).toBeNull()
    expect(fitBox(0, 0, 100, 100, { width: 800, height: 0 })).toBeNull()
    expect(fitBox(0, 0, 0, 100, viewport)).toBeNull()
    expect(fitBox(0, 0, 1600, 600, viewport)).toEqual({ x: 0, y: 0, s: 0.5 })
  })

  it('zooms about the pointer: the world point under it stays put', () => {
    const camera = { x: 0, y: 0, s: 1 }
    const before = toWorld(camera, viewport, 600, 150)
    const zoomed = zoomAt(camera, viewport, 600, 150, -200, 0.1, 10)
    expect(zoomed.s).toBeCloseTo(Math.exp(200 * 0.0015), 10)
    const after = toWorld(zoomed, viewport, 600, 150)
    expect(after.x).toBeCloseTo(before.x, 10)
    expect(after.y).toBeCloseTo(before.y, 10)
    expect(zoomAt(camera, viewport, 0, 0, -1e6, 0.1, 10).s).toBe(10)
    expect(zoomAt(camera, { width: 0, height: 0 }, 0, 0, -100, 0.1, 10)).toEqual(camera)
  })
})

describe('alpha steps', () => {
  it('round to sixths', () => {
    expect(alphaStep(0)).toBe(0)
    expect(alphaStep(1)).toBe(1)
    expect(alphaStep(0.5)).toBe(3 / 6)
    expect(alphaStep(0.08)).toBe(0) // 0.48 sixths
    expect(alphaStep(0.09)).toBe(1 / 6) // 0.54 sixths
    expect(alphaStep(0.62)).toBe(4 / 6) // 3.72 sixths
    expect(alphaStep(0.9)).toBe(5 / 6) // 5.4 sixths
    expect(alphaStep(0.92)).toBe(1) // 5.52 sixths
    for (let a = 0; a <= 1; a += 0.01) {
      const step = alphaStep(a)
      expect(Number.isInteger(Math.round(step * 6 * 1e9) / 1e9)).toBe(true)
      expect(Math.abs(step - a)).toBeLessThanOrEqual(1 / 12 + 1e-12)
    }
  })

  it('clamp to [0, 1] and draw NaN as 0', () => {
    expect(alphaStep(-0.3)).toBe(0)
    expect(alphaStep(1.7)).toBe(1)
    expect(alphaStep(Number.NaN)).toBe(0)
  })
})

describe('the 180 ms fade', () => {
  it('moves linearly from where it was to the target and stops there', () => {
    const state: FadeState = restingFade(1)
    expect(stepFade(state, 50)).toBe(false)
    retarget(state, 0, 0)
    expect(stepFade(state, 45)).toBe(true)
    expect(state.alpha).toBeCloseTo(0.75, 10)
    expect(stepFade(state, 90)).toBe(true)
    expect(state.alpha).toBeCloseTo(0.5, 10)
    expect(stepFade(state, 180)).toBe(false)
    expect(state.alpha).toBe(0)
    expect(stepFade(state, 400)).toBe(false)
  })

  it('turns back from mid-fade without a jump', () => {
    const state: FadeState = { alpha: 1, from: 1, target: 0, startMs: 0 }
    stepFade(state, 90)
    retarget(state, 1, 90)
    expect(state.from).toBeCloseTo(0.5, 10)
    stepFade(state, 90)
    expect(state.alpha).toBeCloseTo(0.5, 10)
    stepFade(state, 180)
    expect(state.alpha).toBeCloseTo(0.75, 10)
  })

  // Source A off at 0 ms, source B off at 90 ms. With one shared
  // start time, A's dot jumped from 0.50 to 0.91 at B's toggle.
  it("keeps each dot's own start time when another dot starts a fade", () => {
    const a = restingFade(1)
    const b = restingFade(1)
    retarget(a, 0, 0)
    stepFade(a, 90)
    expect(a.alpha).toBeCloseTo(0.5, 10)
    retarget(b, 0, 90)
    // A second retarget to the same target leaves the first fade alone.
    retarget(a, 0, 90)
    stepFade(a, 100)
    stepFade(b, 100)
    expect(a.alpha).toBeCloseTo(1 - 100 / 180, 10)
    expect(b.alpha).toBeCloseTo(1 - 10 / 180, 10)
    expect(stepFade(a, 180)).toBe(false)
    expect(a.alpha).toBe(0)
    expect(stepFade(b, 180)).toBe(true)
  })
})

/** A context that records the calls batching cares about. */
function recordingContext() {
  const calls: string[] = []
  const fills: { color: string; alpha: number; arcs: number }[] = []
  let arcs = 0
  const ctx = {
    globalAlpha: 1,
    fillStyle: '',
    beginPath: () => {
      calls.push('beginPath')
      arcs = 0
    },
    moveTo: () => {
      calls.push('moveTo')
    },
    arc: () => {
      calls.push('arc')
      arcs += 1
    },
    fill: () => {
      calls.push('fill')
      fills.push({ color: ctx.fillStyle, alpha: ctx.globalAlpha, arcs })
    },
  }
  return { ctx, calls, fills }
}

describe('ArcBuckets', () => {
  it('draws one path and one fill per color and alpha step', () => {
    const buckets = new ArcBuckets()
    buckets.add('#A78BFA', 1, 10, 10, 2)
    buckets.add('#A78BFA', 0.98, 20, 10, 2) // rounds to the same step
    buckets.add('#A78BFA', 0.5, 30, 10, 2)
    buckets.add('#38BDF8', 1, 40, 10, 2)
    buckets.add('#38BDF8', 0.05, 50, 10, 2) // rounds to 0: not drawn
    expect(buckets.count()).toBe(4)
    expect(buckets.buckets().map((b) => [b.color, b.alpha, b.coords.length / 3])).toEqual([
      ['#A78BFA', 1, 2],
      ['#A78BFA', 0.5, 1],
      ['#38BDF8', 1, 1],
    ])
    const { ctx, calls, fills } = recordingContext()
    expect(buckets.fill(ctx as unknown as CanvasRenderingContext2D)).toBe(3)
    expect(calls.filter((c) => c === 'beginPath')).toHaveLength(3)
    expect(calls.filter((c) => c === 'fill')).toHaveLength(3)
    expect(calls.filter((c) => c === 'moveTo')).toHaveLength(4)
    expect(fills).toEqual([
      { color: '#A78BFA', alpha: 1, arcs: 2 },
      { color: '#A78BFA', alpha: 0.5, arcs: 1 },
      { color: '#38BDF8', alpha: 1, arcs: 1 },
    ])
    expect(ctx.globalAlpha).toBe(1)
  })

  it('empties on clear and fills nothing', () => {
    const buckets = new ArcBuckets()
    buckets.add('#A78BFA', 1, 10, 10, 2)
    buckets.clear()
    expect(buckets.count()).toBe(0)
    const { ctx, calls } = recordingContext()
    expect(buckets.fill(ctx as unknown as CanvasRenderingContext2D)).toBe(0)
    expect(calls).toEqual([])
  })
})

interface Dot {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly r: number
  readonly hidden?: boolean
}

describe('HitGrid', () => {
  // At s = 1 on a 200 x 200 viewport centered on the origin, screen = world + 100.
  const viewport = { width: 200, height: 200 }
  const camera = { x: 0, y: 0, s: 1 }
  const query = (grid: HitGrid<Dot>, sx: number, sy: number, cam: Camera2D = camera): string | null =>
    grid.queryPoint(sx, sy, cam, viewport, (d) => d.r * cam.s, (d) => d.hidden !== true)?.id ?? null
  const gridOf = (dots: readonly Dot[]): HitGrid<Dot> => {
    const grid = new HitGrid<Dot>()
    grid.rebuild(dots, (d) => d)
    return grid
  }

  it('reaches max(6, r + 3) px from a dot', () => {
    expect(hitReachPx(1)).toBe(6)
    expect(hitReachPx(3)).toBe(6)
    expect(hitReachPx(10)).toBe(13)
    const small = gridOf([{ id: 'small', x: 0, y: 0, r: 1 }])
    expect(query(small, 105.9, 100)).toBe('small')
    expect(query(small, 106.1, 100)).toBeNull()
    const big = gridOf([{ id: 'big', x: 0, y: 0, r: 10 }])
    expect(query(big, 112.9, 100)).toBe('big')
    expect(query(big, 113.1, 100)).toBeNull()
  })

  it('reaches a dot larger than a cell on its outer edge, at deep zoom', () => {
    // r 30 at s 1 reaches 33 px: past the 3 x 3 cells around a pointer 32 px away.
    const grid = gridOf([{ id: 'huge', x: 23, y: 0, r: 30 }])
    for (const dx of [24.2, 26, 30, 32]) expect(query(grid, 123 + dx, 100)).toBe('huge')
    expect(query(grid, 123 + 33.1, 100)).toBeNull()
    // The same dot at r 3 drawn at s 10 reaches 33 px too.
    const zoomed = gridOf([{ id: 'small', x: 2.3, y: 0, r: 3 }])
    const deep = { x: 0, y: 0, s: 10 }
    expect(query(zoomed, 123 + 32, 100, deep)).toBe('small')
    expect(query(zoomed, 123 + 33.1, 100, deep)).toBeNull()
  })

  it('returns the closest dot in reach', () => {
    const grid = gridOf([
      { id: 'a', x: 0, y: 0, r: 2 },
      { id: 'b', x: 4, y: 0, r: 2 },
      { id: 'c', x: -20, y: 0, r: 2 },
    ])
    expect(query(grid, 101, 100)).toBe('a')
    expect(query(grid, 103, 100)).toBe('b')
    expect(query(grid, 80, 100)).toBe('c')
    expect(query(grid, 150, 150)).toBeNull()
  })

  it('skips hidden dots, even the closest', () => {
    const grid = gridOf([
      { id: 'hidden', x: 0, y: 0, r: 2, hidden: true },
      { id: 'shown', x: 4, y: 0, r: 2 },
    ])
    expect(query(grid, 100, 100)).toBe('shown')
    const alone = gridOf([{ id: 'hidden', x: 0, y: 0, r: 2, hidden: true }])
    expect(query(alone, 100, 100)).toBeNull()
  })

  it('measures reach in screen px and rebuilds its 24 px cells when the scale changes', () => {
    const grid = gridOf([{ id: 'a', x: 10, y: 10, r: 1 }])
    expect(grid.cellSizeWorld).toBe(0)
    expect(query(grid, 110, 110)).toBe('a')
    expect(grid.cellSizeWorld).toBe(24)
    const zoomed = { x: 0, y: 0, s: 4 }
    // At s = 4 the dot sits at screen (140, 140) with a screen radius of 4: reach 7.
    expect(query(grid, 146.9, 140, zoomed)).toBe('a')
    expect(query(grid, 147.1, 140, zoomed)).toBeNull()
    expect(grid.cellSizeWorld).toBe(6)
  })

  it('finds dots across cell edges and on negative coordinates', () => {
    const grid = gridOf([{ id: 'neg', x: -0.5, y: -23.9, r: 1 }])
    expect(query(grid, 100 + 3, 100 - 23.9)).toBe('neg')
  })

  it('answers null for a 0 x 0 viewport or an unusable camera', () => {
    const grid = gridOf([{ id: 'a', x: 0, y: 0, r: 1 }])
    expect(grid.queryPoint(0, 0, camera, { width: 0, height: 0 }, () => 1, () => true)).toBeNull()
    expect(grid.queryPoint(100, 100, { x: 0, y: 0, s: 0 }, viewport, () => 1, () => true)).toBeNull()
    expect(grid.queryPoint(100, 100, { x: Number.NaN, y: 0, s: 1 }, viewport, () => 1, () => true)).toBeNull()
  })
})

describe('the bench data', () => {
  it('draws exactly 1,070 and 10,000 runs, the same every time', () => {
    for (const count of BENCH_RUN_COUNTS) {
      const a = generateBenchData(count)
      expect(a.runs).toHaveLength(count)
      expect(a.projects.map((p) => p.name)).toEqual(['web-app', 'billing-api', 'infra', 'data-pipeline', 'mobile', 'docs-site'])
      const b = generateBenchData(count)
      expect(b.runs.slice(0, 50).map((r) => [r.x, r.y, r.r, r.color])).toEqual(a.runs.slice(0, 50).map((r) => [r.x, r.y, r.r, r.color]))
    }
    expect(generateBenchData(1070).projects.map((p) => p.runs.length)).toEqual([412, 286, 171, 98, 62, 41])
  })

  it('plays the bench phases in order', () => {
    expect(BENCH_PHASES.map((p) => [p.label, p.ms])).toEqual([
      ['full view', 1200],
      ['snap to web-app', 700],
      ['Esc back out', 900],
      ['snap to billing-api', 900],
      ['source filter fade', 900],
      ['deep zoom, rings on', 900],
    ])
  })
})
