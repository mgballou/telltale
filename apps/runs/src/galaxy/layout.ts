// Where each run's dot sits in its project's galaxy, and how big and bright it draws. Pure: no canvas, no clock.
//
// The jitter comes from a hash of the run's id, not a seeded random stream, where a dot's place
// would hang on every dot drawn before it, so a run keeps its place while its rank stays the same.
//
// The rules:
// - The golden-angle spiral: `ang = i * 2.39996`, `rad = R * sqrt(age)`, with `i` the run's rank
//   among the project's runs in range, newest first, `age = i / n`, and `R` the project's fixed
//   `galaxyRadius`. Hidden runs ship too, so a source or search filter never moves a dot;
//   a range change may.
// - Radius `max(1.1, 1.1 + 1.15 * log10(max(1, tokensTotal / 1e4)))` world units, drawn at
//   `max(0.9, r * s^0.55 * 1.25)` px. An unmeasured run draws at the minimum.
// - Brightness `1 - 0.62 * ageNorm`: the newest runs, at the core, are brightest.

import { GALAXY_HULL_PAD, modelFamilyOf } from 'agent-logs'

import type { CompareRow, IndexRow, ProjectGalaxy } from '../reader/api'

/** The golden angle in radians, to five places. */
export const GOLDEN_ANGLE = 2.39996
/** A hull is drawn this much wider than the galaxy's radius. */
export const HULL_PAD = GALAXY_HULL_PAD
/** Dot radius grows with zoom to this power (`--rx-dot-zoom-exp`). */
export const DOT_ZOOM_EXP = 0.55
/** Sub-agent satellites drawn around one run, at most. */
export const MAX_SATELLITES = 6

/** What a dot and its tooltip read of a run. An `IndexRow` and a `CompareRow` both have it. */
export type GalaxyRow = Pick<IndexRow, keyof CompareRow | 'unmeasuredTokens'>

/** A project's galaxy as the field draws it: a `ProjectGalaxy`, or one period's runs of it. */
export interface FieldGalaxy extends Omit<ProjectGalaxy, 'runs'> {
  readonly runs: readonly { readonly row: GalaxyRow; readonly visible: boolean }[]
}

/** The galaxies a field shows, such as an `IndexView`. */
export interface FieldView {
  /** Concrete canvas colors for families that share a swatch in Compare. */
  readonly modelColors?: ReadonlyMap<string, string>
  readonly projectGalaxies: readonly FieldGalaxy[]
}

export interface GalaxyDot {
  readonly row: GalaxyRow
  /** Index of its galaxy in `GalaxyLayout.hulls`. */
  readonly galaxy: number
  readonly x: number
  readonly y: number
  /** 0 for the newest run in range, toward 1 for the oldest. */
  readonly ageNorm: number
  /** World units, before zoom. */
  readonly baseRadius: number
  readonly family: string
  readonly visible: boolean
}

export interface GalaxyHull {
  readonly id: string
  readonly name: string
  readonly cx: number
  readonly cy: number
  /** The dashed hull's radius in world units: `galaxyRadius * HULL_PAD`. */
  readonly r: number
  readonly totalRuns: number
  readonly visibleRuns: number
}

export interface WorldBounds {
  readonly minX: number
  readonly minY: number
  readonly maxX: number
  readonly maxY: number
}

export interface GalaxyLayout {
  readonly hulls: readonly GalaxyHull[]
  readonly dots: readonly GalaxyDot[]
  /** Every hull, or null when there is none. */
  readonly bounds: WorldBounds | null
}

export function baseRadiusOf(tokensTotal: number): number {
  const tokens = Number.isFinite(tokensTotal) ? tokensTotal : 0
  return Math.max(1.1, 1.1 + 1.15 * Math.log10(Math.max(1, tokens / 1e4)))
}

/** Screen radius at camera scale `s`. */
export function dotRadiusPx(baseRadius: number, s: number): number {
  return Math.max(0.9, baseRadius * Math.pow(s, DOT_ZOOM_EXP) * 1.25)
}

export function brightnessOf(ageNorm: number): number {
  return 1 - 0.62 * ageNorm
}

/** Two numbers in [0, 1) from a run id: FNV-1a, then two steps of Mulberry32. */
export function jitterOf(id: string): readonly [number, number] {
  let h = 0x811c9dc5
  for (let i = 0; i < id.length; i += 1) {
    h ^= id.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  const next = (): number => {
    h = (h + 0x6d2b79f5) >>> 0
    let t = h
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return [next(), next()]
}

/** One dot per run of each galaxy, in the reply's order (newest first within a galaxy). */
export function layoutGalaxies(galaxies: readonly FieldGalaxy[]): GalaxyLayout {
  const hulls: GalaxyHull[] = []
  const dots: GalaxyDot[] = []
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY

  for (const g of galaxies) {
    const { galaxyCenter, galaxyRadius } = g.project
    const cx = Number.isFinite(galaxyCenter.x) ? galaxyCenter.x : 0
    const cy = Number.isFinite(galaxyCenter.y) ? galaxyCenter.y : 0
    // A project the index has not sized yet still gets a hull that holds one dot.
    const R = galaxyRadius > 0 && Number.isFinite(galaxyRadius) ? galaxyRadius : 9.5
    const galaxy = hulls.length
    const hull: GalaxyHull = { id: g.project.id, name: g.project.name, cx, cy, r: R * HULL_PAD, totalRuns: g.totalRuns, visibleRuns: g.visibleRuns }
    hulls.push(hull)
    minX = Math.min(minX, cx - hull.r)
    minY = Math.min(minY, cy - hull.r)
    maxX = Math.max(maxX, cx + hull.r)
    maxY = Math.max(maxY, cy + hull.r)

    const n = g.runs.length
    for (let i = 0; i < n; i += 1) {
      const run = g.runs[i]
      if (run === undefined) continue
      const age = n > 0 ? i / n : 0
      const [u, v] = jitterOf(run.row.runId)
      const ang = i * GOLDEN_ANGLE + (u - 0.5) * 0.5
      const rad = R * Math.sqrt(age) * (0.9 + 0.15 * v)
      dots.push({
        row: run.row,
        galaxy,
        x: cx + Math.cos(ang) * rad,
        y: cy + Math.sin(ang) * rad,
        ageNorm: age,
        baseRadius: baseRadiusOf(run.row.tokensTotal),
        family: modelFamilyOf(run.row.primaryModel),
        visible: run.visible,
      })
    }
  }

  return { hulls, dots, bounds: hulls.length === 0 ? null : { minX, minY, maxX, maxY } }
}

/** The satellites a run draws once zoomed in: one per sub-agent, at most `MAX_SATELLITES`. */
export function satellitesOf(subAgentCount: number): number {
  return Number.isFinite(subAgentCount) && subAgentCount > 0 ? Math.min(MAX_SATELLITES, Math.floor(subAgentCount)) : 0
}

/** Screen room kept around the field when it fits every galaxy: the label tabs sit above a hull. */
export const FIT_PAD = { x: 40, top: 56, bottom: 48 } as const
/** A field of one small galaxy would otherwise fill the window with a handful of huge dots. */
export const MAX_FIT_SCALE = 6

export interface FitCamera {
  readonly x: number
  readonly y: number
  readonly s: number
}

/** The camera that shows every hull, with room for the tabs above and the hint below. Null when nothing fits. */
export function fitAllCamera(bounds: WorldBounds | null, width: number, height: number): FitCamera | null {
  if (bounds === null || !(width > 0 && height > 0)) return null
  const w = Math.max(1e-6, bounds.maxX - bounds.minX)
  const h = Math.max(1e-6, bounds.maxY - bounds.minY)
  const roomX = Math.max(1, width - 2 * FIT_PAD.x)
  const roomY = Math.max(1, height - FIT_PAD.top - FIT_PAD.bottom)
  const s = Math.min(MAX_FIT_SCALE, roomX / w, roomY / h)
  const camera = {
    x: (bounds.minX + bounds.maxX) / 2,
    // Shift the world down by half the difference between the top and bottom room.
    y: (bounds.minY + bounds.maxY) / 2 - (FIT_PAD.top - FIT_PAD.bottom) / 2 / s,
    s,
  }
  return Number.isFinite(camera.x) && Number.isFinite(camera.y) && Number.isFinite(s) && s > 0 ? camera : null
}

export interface LabelBox {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

/**
 * Which label tabs to draw, in order of priority: a tab that would overlap one already placed, or
 * lies wholly off the field, is skipped. With hundreds of projects the full view stays readable.
 */
export function placeLabels(boxes: readonly LabelBox[], width: number, height: number, gap = 4): boolean[] {
  const placed: LabelBox[] = []
  return boxes.map((b) => {
    if (b.x + b.w < 0 || b.y + b.h < 0 || b.x > width || b.y > height) return false
    const hits = placed.some((p) => b.x < p.x + p.w + gap && p.x < b.x + b.w + gap && b.y < p.y + p.h + gap && p.y < b.y + b.h + gap)
    if (hits) return false
    placed.push(b)
    return true
  })
}

/** `name  count`, or `name  visible / total` while a filter hides some. */
export function labelText(name: string, visibleRuns: number, totalRuns: number, maxName = 28): string {
  const short = name.length > maxName ? `${name.slice(0, maxName - 1)}…` : name
  return visibleRuns === totalRuns ? `${short}  ${String(totalRuns)}` : `${short}  ${String(visibleRuns)} / ${String(totalRuns)}`
}
