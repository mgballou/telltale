// The galaxy's pure parts — where each dot sits, its size and brightness, the model
// swatch, the full-view camera, the label tabs and which prompt the field shows. The real check
// is `node scripts/app-check.mjs index` against the built Windows app.

import { describe, expect, it } from 'vitest'

import {
  HULL_PAD,
  MAX_SATELLITES,
  baseRadiusOf,
  brightnessOf,
  dotRadiusPx,
  fitAllCamera,
  jitterOf,
  labelText,
  layoutGalaxies,
  placeLabels,
  satellitesOf,
} from '../src/galaxy/layout'
import type { GalaxyDot } from '../src/galaxy/layout'
import type { IndexView } from '../src/reader/api'
import { promptOf } from '../src/routes/index-screen'
import type { IndexState } from '../src/routes/index-screen'
import { modelSwatchOf } from '../src/tokens/model-swatch'
import { galaxy, project, row, runsOf, viewOf } from './galaxy-fixtures'

describe('dot size and brightness', () => {
  it('sizes a dot by tokens on a log scale, with a floor for small and unmeasured runs', () => {
    expect(baseRadiusOf(0)).toBe(1.1)
    expect(baseRadiusOf(10_000)).toBe(1.1)
    expect(baseRadiusOf(100_000)).toBeCloseTo(2.25, 10)
    expect(baseRadiusOf(10_000_000)).toBeCloseTo(1.1 + 1.15 * 3, 10)
    expect(baseRadiusOf(Number.NaN)).toBe(1.1)
  })

  it('draws a dot at max(0.9, r * s^0.55 * 1.25) px', () => {
    expect(dotRadiusPx(2, 1)).toBeCloseTo(2.5, 10)
    expect(dotRadiusPx(2, 4)).toBeCloseTo(2 * Math.pow(4, 0.55) * 1.25, 10)
    expect(dotRadiusPx(1.1, 0.01)).toBe(0.9)
  })

  it('makes the newest run brightest: 1 at the core, 0.38 at the edge', () => {
    expect(brightnessOf(0)).toBe(1)
    expect(brightnessOf(1)).toBeCloseTo(0.38, 10)
  })

  it('draws one satellite per sub-agent, at most six', () => {
    expect(satellitesOf(0)).toBe(0)
    expect(satellitesOf(2)).toBe(2)
    expect(satellitesOf(40)).toBe(MAX_SATELLITES)
  })
})

describe('the model swatch', () => {
  it('maps each family to its swatch, and Gemini and unknown models to other', () => {
    const cases: [string, string][] = [
      ['claude-opus-5', 'opus'],
      ['claude-opus-4-5', 'opus'],
      ['claude-sonnet-5', 'sonnet'],
      ['claude-haiku-4-5', 'haiku'],
      ['gpt-6-luna', 'luna'],
      ['gpt-5.2-codex', 'luna'],
      ['o3', 'luna'],
      ['gpt-6.1-sol', 'sol'],
      ['gpt-6.2-sol', 'sol'],
      ['gpt-5-mini', 'sol'],
      ['gpt-5.1-codex-mini', 'sol'],
      ['gpt-5-nano', 'sol'],
      ['o4-mini', 'sol'],
      ['gpt-oss-120b', 'other'],
      ['gemini-4-argon', 'other'],
      ['mystery-model', 'other'],
    ]
    for (const [family, swatch] of cases) expect([family, modelSwatchOf(family)]).toEqual([family, swatch])
  })

  // Amber is only for `gpt-5*`, `o3*` and `gpt-codex*`, not every `gpt-*`.
  it('gives amber only to its own families, and gray to other GPT models', () => {
    const cases: [string, string][] = [
      ['gpt-5', 'luna'],
      ['gpt-5.1-codex-max', 'luna'],
      ['gpt-codex-2', 'luna'],
      ['o3-pro', 'luna'],
      ['gpt-4o', 'other'],
      ['gpt-4.1', 'other'],
      ['gpt-4-turbo', 'other'],
      ['gpt-3.5-turbo', 'other'],
      ['gpt-6', 'other'],
      ['o1', 'other'],
      ['codex-latest', 'other'],
      ['gpt-4o-mini', 'sol'],
      ['o4-mini-high', 'sol'],
      ['codex-mini-latest', 'sol'],
      ['gpt-6-lunar', 'other'],
      ['gemini-3.8-flash-mini', 'other'],
    ]
    for (const [family, swatch] of cases) expect([family, modelSwatchOf(family)]).toEqual([family, swatch])
  })
})

describe('layoutGalaxies', () => {
  const p = project('/p/web-app', 'web-app', 100, -50, 20)

  it('puts the newest run at the core and spreads older ones out on the golden-angle spiral', () => {
    const { dots, hulls, bounds } = layoutGalaxies([galaxy(p, runsOf(20))])
    expect(dots).toHaveLength(20)
    const first = dots[0]
    expect(first?.ageNorm).toBe(0)
    expect([first?.x, first?.y]).toEqual([100, -50])
    const dist = (d: GalaxyDot | undefined) => Math.hypot((d?.x ?? 0) - 100, (d?.y ?? 0) + 50)
    expect(dist(dots[19])).toBeGreaterThan(dist(dots[1]))
    // Every dot inside its hull.
    for (const d of dots) expect(dist(d)).toBeLessThanOrEqual(p.galaxyRadius * HULL_PAD)
    expect(hulls[0]?.r).toBeCloseTo(p.galaxyRadius * HULL_PAD, 10)
    expect(bounds).toEqual({ minX: 100 - p.galaxyRadius * HULL_PAD, minY: -50 - p.galaxyRadius * HULL_PAD, maxX: 100 + p.galaxyRadius * HULL_PAD, maxY: -50 + p.galaxyRadius * HULL_PAD })
  })

  it('never moves a dot when a filter hides runs: hidden runs keep their rank', () => {
    const shown = layoutGalaxies([galaxy(p, runsOf(12))]).dots
    const hidden = layoutGalaxies([galaxy(p, runsOf(12).map((r, i) => ({ ...r, visible: i % 3 !== 0 })))]).dots
    expect(hidden.map((d) => [d.x, d.y])).toEqual(shown.map((d) => [d.x, d.y]))
    expect(hidden.filter((d) => !d.visible)).toHaveLength(4)
  })

  it('gives each run the same jitter every time, from its id', () => {
    expect(jitterOf('run-7')).toEqual(jitterOf('run-7'))
    expect(jitterOf('run-7')).not.toEqual(jitterOf('run-8'))
    for (const u of jitterOf('a')) expect(u >= 0 && u < 1).toBe(true)
  })

  it('reads size from tokens and family from the primary model, and keeps the visible flag', () => {
    const [dot] = layoutGalaxies([galaxy(p, [{ row: row(0, { tokensTotal: 0, primaryModel: 'claude-haiku-4-5-20251001' }), visible: false }])]).dots
    expect(dot?.baseRadius).toBe(1.1)
    expect(dot?.family).toBe('claude-haiku-4-5')
    expect(dot?.visible).toBe(false)
  })

  it('has no bounds and no dots with no galaxies', () => {
    expect(layoutGalaxies([])).toEqual({ hulls: [], dots: [], bounds: null })
  })
})

describe('fitAllCamera', () => {
  it('fits every hull with room for the tabs above, centered across', () => {
    const cam = fitAllCamera({ minX: -100, minY: -50, maxX: 100, maxY: 50 }, 1000, 600)
    expect(cam).not.toBeNull()
    if (cam === null) return
    // 920 px across for 200 units, 496 px down for 100: the width decides.
    expect(cam.s).toBeCloseTo(4.6, 10)
    expect(cam.x).toBe(0)
    // The top room (56) is larger than the bottom (48), so the world sits 4 px lower.
    expect(cam.y).toBeCloseTo(-4 / 4.6, 10)
  })

  it('caps the scale for one small galaxy and answers null with nothing to fit', () => {
    expect(fitAllCamera({ minX: -1, minY: -1, maxX: 1, maxY: 1 }, 1000, 600)?.s).toBe(6)
    expect(fitAllCamera(null, 1000, 600)).toBeNull()
    expect(fitAllCamera({ minX: 0, minY: 0, maxX: 1, maxY: 1 }, 0, 0)).toBeNull()
  })
})

describe('label tabs', () => {
  it('reads name and count, or visible / total while a filter hides some', () => {
    expect(labelText('web-app', 412, 412)).toBe('web-app  412')
    expect(labelText('web-app', 131, 412)).toBe('web-app  131 / 412')
    expect(labelText('a-very-long-project-name-that-goes-on', 3, 3)).toBe('a-very-long-project-name-th…  3')
  })

  it('drops a tab that would cover one placed before it, and tabs off the field', () => {
    const boxes = [
      { x: 10, y: 10, w: 100, h: 20 },
      { x: 60, y: 15, w: 100, h: 20 },
      { x: 300, y: 10, w: 50, h: 20 },
      { x: -500, y: 10, w: 50, h: 20 },
    ]
    expect(placeLabels(boxes, 800, 600)).toEqual([true, false, true, false])
  })
})

describe('the field prompt (Loading, Empty)', () => {
  const state = (view: IndexView | null, scanning: boolean): IndexState => ({
    shown: view === null ? null : { view, meta: { range: '30d', indexVersion: 1, scanning } },
    error: null,
    scanning,
    refreshingAfterScan: false,
  })
  const p = project('/p/a', 'a', 0, 0, 3)

  it('says Scanning logs… while a scan runs and nothing is indexed', () => {
    expect(promptOf(state(null, true))).toBe('scanning')
    expect(promptOf(state(viewOf([]), true))).toBe('scanning')
    expect(promptOf(state(null, false))).toBeNull()
  })

  it('asks for log folders with no sources, and says no runs match with sources but no runs', () => {
    expect(promptOf(state(viewOf([], []), false))).toBe('no-sources')
    expect(promptOf(state(viewOf([]), false))).toBe('no-runs')
    expect(promptOf(state(viewOf([galaxy(p, runsOf(3).map((r) => ({ ...r, visible: false })))]), false))).toBe('no-runs')
  })

  it('shows no prompt once runs are drawn, scanning or not', () => {
    expect(promptOf(state(viewOf([galaxy(p, runsOf(3))]), false))).toBeNull()
    expect(promptOf(state(viewOf([galaxy(p, runsOf(3))]), true))).toBeNull()
  })
})
