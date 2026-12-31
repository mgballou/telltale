// `GalaxyField` in `mode='index'`: every project's
// galaxy on RendererCore, one dot per run. It grew out of
// routes/canvas-bench-scene.ts.
//
// Everything that changes per frame lives on this object, outside React.
// React hears only when the hovered run changes; the field's counts go to `onState` once it comes
// to rest, and each new view's first frame sets a `runs:index-frame` mark, so a check can read
// what was drawn without a test hook.
//
// The camera's keys: F snaps to the galaxy whose hull holds the view's center, or in a gap to the
// one whose hull edge is nearest, double-click to the project under the pointer, both in the
// 300 ms cubic ease, and Esc flies back to the full view. Above 1.6x the snap HUD brackets the
// project F would pick; the scene draws the
// brackets and tells React only when the badge's project or zoom figure changes. Each camera move
// ends with a `runs:camera-move` mark: how it began, its project, its frame times and draw times.
// The rules themselves are in ./snap.ts.
//
// The canvas takes focus. Arrows then go from project to project on the Index, and from run to run
// in Project, by place on screen (./travel.ts); Home goes to the first and End to the last; Enter
// does what a click or double-click would. The keys and the pointer share the ring and the tooltip:
// the last one used has them.

import {
  ArcBuckets,
  CanvasSurface,
  FADE_MS,
  HitGrid,
  alphaStepIndex,
  cameraAt,
  flyTo,
  isEmptyViewport,
  isUsableCamera,
  panFrom,
  projection,
  restingFade,
  retarget,
  SNAP_MS,
  stepFade,
  toScreen,
  toWorld,
  zoomAt,
} from '../canvas'
import type { Camera2D, CameraAnimation, FadeState, Viewport } from '../canvas'
import type { ProjectGalaxy } from '../reader/api'
import { ALL_TOKENS } from '../tokens/tokens'
import { SWATCH_TOKEN, modelSwatchOf } from '../tokens/model-swatch'
import type { ModelSwatch } from '../tokens/model-swatch'
import { reducedMotion } from '../lib/platform'
import { brightnessOf, dotRadiusPx, fitAllCamera, labelText, layoutGalaxies, placeLabels, satellitesOf } from './layout'
import type { FieldGalaxy, FieldView, GalaxyDot, GalaxyLayout, GalaxyRow, LabelBox } from './layout'
import { isArrow, nextStop } from './travel'
import type { Arrow, Stop } from './travel'
import { BRACKET_PAD, fSnapTarget, galaxyRadiusOf, hudShows, hullUnder, isAt, maxScaleFor, snapCamera, zoomText } from './snap'

/** Sub-agent rings draw past this zoom over the full view (`--rx-ring-zoom-min`). */
export const RING_ZOOM_MIN = 1.4
/** A press that moves less than this many px is a click, not a drag. */
const CLICK_SLOP_PX = 3
/** A wheel gesture ends, and its `runs:camera-move` mark is set, this long after its last event. */
const WHEEL_IDLE_MS = 200
/** The snap brackets' arms, and the badge's place above the top-left one. */
const BRACKET_ARM_PX = 18
const BADGE_RISE_PX = 26
const GRID_STEP_PX = 80
const CROSSHAIR_INSET_PX = 20
const CROSSHAIR_ARM_PX = 7
/**
 * Level of detail, so a field of hundreds of small projects stays calm: a hull smaller than this
 * on screen is not stroked (a 2 px dashed circle reads as a sub-agent ring), and a galaxy smaller
 * than the second gets no tab. Zooming in brings both back.
 */
export const HULL_MIN_PX = 6
export const LABEL_MIN_HULL_PX = 12
const TAB_HEIGHT_PX = 20
const TAB_STEM_PX = 6
const SATELLITE_PX = 1.8
const FULL_TURN = Math.PI * 2
/** The satellite stroke: a hollow gray ring, not a model color. */
const RING_STROKE = 'rgba(170, 176, 188, 0.55)'
/** The keys' ring around a project: this wide, this far out from its hull, and never tighter than the third. */
const KEY_RING_PX = 2
const KEY_RING_GAP_PX = 4
const KEY_RING_MIN_PX = 10
/** The keys bring a project or run into view when it is nearer the field's edge than this. */
const KEY_EDGE_PX = 24

export interface GalaxyPalette {
  readonly grid: string
  readonly crosshair: string
  readonly hull: string
  readonly dimDot: string
  readonly focus: string
  readonly panel: string
  readonly borderStrong: string
  readonly fg: string
  readonly fontMono: string
  readonly swatches: Readonly<Record<ModelSwatch, string>>
}

function fallback(name: string): string {
  return ALL_TOKENS.find((t) => t.name === name)?.value ?? '#9CA3AF'
}

/** Reads the tokens once, at mount: Canvas needs color strings, not `var(...)`. */
export function readPalette(root: Element | null): GalaxyPalette {
  const style = root === null || typeof getComputedStyle !== 'function' ? null : getComputedStyle(root)
  const read = (name: string): string => {
    const value = style?.getPropertyValue(name).trim() ?? ''
    return value === '' ? fallback(name) : value
  }
  const swatches: Record<ModelSwatch, string> = {
    opus: read(SWATCH_TOKEN.opus),
    sonnet: read(SWATCH_TOKEN.sonnet),
    haiku: read(SWATCH_TOKEN.haiku),
    luna: read(SWATCH_TOKEN.luna),
    sol: read(SWATCH_TOKEN.sol),
    other: read(SWATCH_TOKEN.other),
  }
  return {
    grid: read('--rx-grid-line'),
    crosshair: read('--rx-crosshair'),
    hull: read('--rx-hull-stroke'),
    dimDot: read('--rx-dim-dot'),
    focus: read('--rx-focus-ring'),
    panel: read('--rx-bg-panel'),
    borderStrong: read('--rx-border-strong'),
    fg: read('--rx-fg'),
    fontMono: read('--rx-font-mono'),
    swatches,
  }
}

/** What the field drew in its last frame, for `data-state` and the check. Counts only. */
export interface GalaxyFieldState {
  readonly width: number
  readonly height: number
  /** Galaxies in the view, on screen or not. */
  readonly galaxies: number
  /** Hulls on screen. */
  readonly projects: number
  readonly labels: number
  /** Dots drawn, in color or as a faded ghost. */
  readonly dots: number
  /** Runs in the view: every `GalaxyRun` of every galaxy. */
  readonly expected: number
  readonly visibleExpected: number
  /** Sub-agent satellites drawn, and the runs that drew them. */
  readonly rings: number
  readonly ringRuns: number
  /** Shown runs on screen that have sub-agents, rings or not. */
  readonly subAgentRunsOnScreen: number
  readonly hovered: string | null
  /** The project or run the arrow keys are on, while the canvas has the keys. */
  readonly cursor: string | null
  /** White hover rings drawn: 0 or 1. */
  readonly hoverRings: number
  /** Scale over the full view's scale. */
  readonly zoom: number
  /** The deepest the wheel goes, over the full view's scale. */
  readonly maxZoom: number
  readonly camera: { readonly x: number; readonly y: number; readonly s: number }
  /** The project the snap HUD brackets, or null while it hides. */
  readonly hud: string | null
  /** Search matches are on show: every other dot is gray. */
  readonly searchActive: boolean
  /** Runs in the view that the search matched, on screen or not. */
  readonly searchMatched: number
  /** White match rings drawn on screen. */
  readonly searchRings: number
  /** White rings drawn on screen for `setMatched`'s runs. */
  readonly matchedRings: number
  readonly frames: number
}

/** The search palette's matches, numbered by the call that found them. */
export interface SearchMatches {
  readonly seq: number
  readonly runIds: ReadonlySet<string>
}

/** Rides along with a view into its `runs:index-frame` mark. */
export interface ViewMeta {
  readonly range: string
  readonly indexVersion: number
  readonly scanning: boolean
}

/** What the snap HUD shows: the bracketed project and the zoom figure. */
export interface SnapHudView {
  readonly projectId: string
  readonly name: string
  /** `zoom 3.4×` */
  readonly zoomText: string
}

/** What began a camera move. */
export type CameraVia = 'wheel' | 'drag' | 'f' | 'dblclick' | 'esc' | 'enter' | 'arrow'

const EASED: ReadonlySet<CameraVia> = new Set(['f', 'dblclick', 'esc', 'enter', 'arrow'])

interface CameraMove {
  readonly via: CameraVia
  readonly projectId: string | null
  readonly startMs: number
  readonly zoomFrom: number
  readonly frameAt: number[]
  readonly drawMs: number[]
}

/** What put the ring on a run. */
export type HoverVia = 'pointer' | 'key'

/** What the arrow keys are on: a project on the Index, a run in Project. */
export type KeyTarget =
  | { readonly kind: 'project'; readonly id: string; readonly galaxy: FieldGalaxy }
  | { readonly kind: 'run'; readonly id: string; readonly row: GalaxyRow }

export interface GalaxySceneOptions {
  readonly projectMode?: boolean
  /** A picture of the full view: no zoom, pan, snap, click or key. A dot under the pointer still says which run it is. */
  readonly still?: boolean
  readonly palette: GalaxyPalette
  /** The hovered run changed; `anchor` is in window coordinates. */
  readonly onHoverRun?: (run: GalaxyRow | null, anchor: { readonly x: number; readonly y: number } | null, via: HoverVia) => void
  /** The project or run the keys start on: where the person was when they left this screen. */
  readonly startAt?: string | null
  /** The keys moved to another project or run, or its figures changed; null when the canvas lost the keys. */
  readonly onKeyTarget?: (target: KeyTarget | null) => void
  /** Project mode opens Record; the Index passes none, so a click opens nothing. */
  readonly onClickRun?: (run: GalaxyRow) => void
  /** F or double-click picked a project. The camera snaps either way; the Project screen will open here. */
  readonly onSnapProject?: (project: ProjectGalaxy['project']) => void
  /** The snap HUD's project or zoom figure changed, or it hid (null). Called outside a frame. */
  readonly onSnapHud?: (hud: SnapHudView | null) => void
  /** Each frame the HUD shows: where the badge's top-left corner goes, in canvas px. */
  readonly placeSnapBadge?: (x: number, y: number) => void
  readonly onState?: (state: GalaxyFieldState) => void
}

/** The box of a tab that is not drawn. */
const OFF_FIELD: LabelBox = { x: -1e9, y: -1e9, w: 0, h: 0 }

const round2 = (n: number): number => Math.round(n * 100) / 100

export class GalaxyScene {
  private readonly options: GalaxySceneOptions
  private readonly canvas: HTMLCanvasElement
  private readonly surface: CanvasSurface
  private readonly buckets = new ArcBuckets()
  private readonly grid = new HitGrid<GalaxyDot>()
  private modelColors: FieldView['modelColors']
  private readonly colorOfFamily = new Map<string, string>()
  private readonly labelWidths = new Map<string, number>()
  private layout: GalaxyLayout = { hulls: [], dots: [], bounds: null }
  /** The reply's galaxies, in the order of `layout.hulls`, so a snap can hand on its `Project`. */
  private galaxies: readonly FieldGalaxy[] = []
  private fades = new Map<string, FadeState>()
  private meta: ViewMeta | null = null
  private markPending = false
  private viewport: Viewport = { width: 0, height: 0 }
  private camera: Camera2D = { x: 0, y: 0, s: 1 }
  private fitScale = 1
  private maxScale = 1
  private animation: CameraAnimation | null = null
  /** The move under way, from its first input to its last frame. */
  private move: CameraMove | null = null
  private moveIdle: ReturnType<typeof setTimeout> | null = null
  /** The last press was a drag, so a double-click it ends is not a snap. */
  private pressMoved = false
  /** The galaxy the HUD brackets, and what React last heard about it. */
  private hudTarget: number | null = null
  private hudKey = ''
  /** The camera follows the full view across resizes and new views until the person zooms or pans. */
  private fitted = true
  private hover: GalaxyDot | null = null
  /** The pointer's last place over the canvas, in canvas px, so hover can be found again after the camera moves. */
  private pointer: { readonly x: number; readonly y: number } | null = null
  /** The canvas has the keys: it took focus from one, or an arrow was the last thing used. */
  private keyed = false
  /** The project or run the keys are on, or were last on. */
  private cursorId: string | null
  /** The pointer's last place in the window. A page that changes under a still pointer sends a move with no movement. */
  private pointerClient: { readonly x: number; readonly y: number } | null = null
  private press: { readonly x: number; readonly y: number; readonly camera: Camera2D; moved: boolean } | null = null
  private counts: Omit<GalaxyFieldState, 'width' | 'height' | 'galaxies' | 'hovered' | 'cursor' | 'zoom' | 'maxZoom' | 'camera' | 'hud' | 'frames' | 'expected' | 'visibleExpected' | 'searchActive'> = {
    projects: 0,
    labels: 0,
    dots: 0,
    rings: 0,
    ringRuns: 0,
    subAgentRunsOnScreen: 0,
    hoverRings: 0,
    searchMatched: 0,
    searchRings: 0,
    matchedRings: 0,
  }
  /** The matches on show, and how far the field has faded to them (0 colors, 1 gray with rings). */
  private search: SearchMatches | null = null
  private readonly searchFade: FadeState = restingFade(0)
  /** New matches: the next frame sets a `runs:search-frame` mark. */
  private searchMarkPending = false
  private matched: ReadonlySet<string> | null = null
  private frames = 0
  private readonly cleanups: (() => void)[] = []

  constructor(canvas: HTMLCanvasElement, options: GalaxySceneOptions) {
    this.canvas = canvas
    this.options = options
    this.cursorId = options.startAt ?? null
    this.listen()
    // Last: the surface measures and may draw inside its constructor.
    this.surface = new CanvasSurface(canvas, {
      onResize: (width, height) => {
        this.resized(width, height)
      },
      onFrame: (ctx, nowMs, width, height) => this.frame(ctx, nowMs, width, height),
    })
  }

  destroy(): void {
    for (const cleanup of this.cleanups) cleanup()
    if (this.moveIdle !== null) clearTimeout(this.moveIdle)
    this.moveIdle = null
    this.move = null
    this.surface.destroy()
  }

  /**
   * F: snaps to the galaxy whose hull holds the view's center (the nearest center if several
   * do), or in a gap to the galaxy whose hull edge is nearest. False when there is none.
   */
  snapNearest(): boolean {
    const i = fSnapTarget(this.layout.hulls, this.camera.x, this.camera.y)
    return i !== null && this.snapTo(i, 'f')
  }

  /** Esc: flies back to the full view. False, and nothing moves, when the camera is there or on its way. */
  zoomOut(): boolean {
    const full = fitAllCamera(this.layout.bounds, this.viewport.width, this.viewport.height)
    if (full === null) return false
    const heading = this.animation?.to ?? this.camera
    if (isAt(heading, full)) return false
    this.fitted = true
    this.fly(full, 'esc', null)
    return true
  }

  /**
   * Shows a new reply. `refit` sends the camera back to the full view (a new range); otherwise it
   * stays where the person left it, and follows the full view only if they have not moved it.
   * A run whose `visible` flips fades over 180 ms from wherever its alpha is.
   */
  setView(view: FieldView | null, meta: ViewMeta | null, refit: boolean): void {
    const nowMs = performance.now()
    this.modelColors = view?.modelColors
    this.galaxies = view?.projectGalaxies ?? []
    this.layout = layoutGalaxies(this.galaxies)
    const fades = new Map<string, FadeState>()
    for (const dot of this.layout.dots) {
      const target = dot.visible ? 1 : 0
      const fade = this.fades.get(dot.row.runId) ?? restingFade(target)
      retarget(fade, target, nowMs)
      fades.set(dot.row.runId, fade)
    }
    this.fades = fades
    this.meta = meta
    this.markPending = true
    // The items changed, so the grid must too (and with them the largest reach it searches).
    this.grid.rebuild(this.layout.dots, (dot) => dot)
    if (refit) this.fitted = true
    this.refit()
    if (this.keyed) this.pointAgain()
    else this.findHoverAgain()
    this.surface.wake()
  }

  /** Puts the keys' ring on this project or run, as the list behind the canvas does when it takes focus. */
  pointTo(id: string): void {
    const i = this.stops().findIndex((stop) => stop.id === id)
    if (i >= 0) this.point(i)
  }

  /** Takes the keys' ring and tooltip off. The place is kept for the next arrow. */
  releaseKeys(): void {
    if (!this.keyed) return
    this.keyed = false
    this.setHover(null)
    this.surface.wake()
    this.options.onKeyTarget?.(null)
  }

  /**
   * Shows the search palette's matches: over 180 ms every other dot turns one gray, and each match
   * turns white with a ring. Null fades the colors back. Tabs keep their counts either way.
   */
  setSearch(search: SearchMatches | null): void {
    if (search === this.search) return
    this.search = search
    retarget(this.searchFade, search === null ? 0 : 1, performance.now())
    this.searchMarkPending = true
    this.surface.wake()
  }

  /** Rings these runs' dots in white and leaves every dot its color. Null takes the rings off. */
  setMatched(runIds: ReadonlySet<string> | null): void {
    if (runIds === this.matched) return
    this.matched = runIds
    this.surface.wake()
  }

  state(): GalaxyFieldState {
    const size = this.surface.size
    let visibleExpected = 0
    for (const dot of this.layout.dots) if (dot.visible) visibleExpected += 1
    return {
      ...this.counts,
      width: size.width,
      height: size.height,
      galaxies: this.layout.hulls.length,
      expected: this.layout.dots.length,
      visibleExpected,
      hovered: this.hover?.row.runId ?? null,
      cursor: this.keyed ? this.cursorId : null,
      zoom: this.zoom(),
      maxZoom: this.fitScale > 0 ? this.maxScale / this.fitScale : 0,
      camera: { x: this.camera.x, y: this.camera.y, s: this.camera.s },
      hud: this.hudTarget === null ? null : (this.layout.hulls[this.hudTarget]?.id ?? null),
      searchActive: this.search !== null,
      frames: this.frames,
    }
  }

  private zoom(): number {
    return this.fitScale > 0 ? this.camera.s / this.fitScale : 0
  }

  /** Picks galaxy `i`: tells the caller, and eases the camera there unless it is there already. */
  private snapTo(i: number, via: CameraVia): boolean {
    const hull = this.layout.hulls[i]
    if (hull === undefined) return false
    const target = snapCamera(hull, this.viewport, this.fitScale)
    if (target === null) return false
    this.fitted = false
    // Where the camera is heading, not where it is: a repeated F during the ease lets it run on.
    const heading = this.animation?.to ?? this.camera
    if (!isAt(heading, target)) this.fly(target, via, hull.id)
    if (this.animation === null) this.openProject(hull.id)
    return true
  }

  private openProject(id: string): void {
    const galaxy = this.galaxies.find((g) => g.project.id === id)
    if (galaxy !== undefined) this.options.onSnapProject?.(galaxy.project)
  }

  /** Starts a 300 ms ease to `target`, as a new camera move. */
  private fly(target: Camera2D, via: CameraVia, projectId: string | null): void {
    const startMs = performance.now()
    // With reduced motion the ease is already over when it starts, so its first frame lands it.
    const animation = flyTo(this.camera, target, reducedMotion() ? startMs - SNAP_MS : startMs)
    if (animation === null) return
    this.endMove(true)
    this.animation = animation
    this.move = { via, projectId, startMs, zoomFrom: this.zoom(), frameAt: [], drawMs: [] }
    this.surface.wake()
  }

  /** A wheel or a drag takes the camera from an ease, wherever it has got to. */
  private stopAnimation(): void {
    if (this.animation === null) return
    this.animation = null
    if (this.move !== null && EASED.has(this.move.via)) this.endMove(true)
  }

  /** Opens a wheel or drag move, or carries on the one under way. A wheel move ends once the wheel rests. */
  private track(via: 'wheel' | 'drag'): void {
    if (this.move?.via !== via) {
      this.endMove(true)
      this.move = { via, projectId: null, startMs: performance.now(), zoomFrom: this.zoom(), frameAt: [], drawMs: [] }
    }
    if (via !== 'wheel') return
    if (this.moveIdle !== null) clearTimeout(this.moveIdle)
    this.moveIdle = setTimeout(() => {
      this.moveIdle = null
      if (this.move?.via === 'wheel') this.endMove(false)
    }, WHEEL_IDLE_MS)
  }

  /**
   * Closes the move under way with a `runs:camera-move` mark: frame times in ms between frames,
   * draw times, and, for an ease, the time from the key or double-click to the frame that landed.
   */
  private endMove(interrupted: boolean): void {
    const move = this.move
    if (move === null) return
    this.move = null
    if (this.moveIdle !== null) clearTimeout(this.moveIdle)
    this.moveIdle = null
    const frameMs: number[] = []
    for (let i = 1; i < move.frameAt.length; i += 1) frameMs.push(round2((move.frameAt[i] ?? 0) - (move.frameAt[i - 1] ?? 0)))
    const lastAt = move.frameAt.at(-1) ?? move.startMs
    performance.mark('runs:camera-move', {
      detail: {
        via: move.via,
        projectId: move.projectId,
        interrupted,
        startMs: round2(move.startMs),
        durationMs: round2(lastAt - move.startMs),
        frames: move.frameAt.length,
        frameMs,
        drawMs: move.drawMs.map(round2),
        zoomFrom: move.zoomFrom,
        zoomTo: this.zoom(),
        camera: { x: this.camera.x, y: this.camera.y, s: this.camera.s },
      },
    })
  }

  private colorOf(family: string): string {
    let color = this.colorOfFamily.get(family)
    if (color === undefined) {
      color = this.options.palette.swatches[modelSwatchOf(family)]
      this.colorOfFamily.set(family, color)
    }
    return color
  }

  private fadeOf(dot: GalaxyDot): number {
    return this.fades.get(dot.row.runId)?.alpha ?? (dot.visible ? 1 : 0)
  }

  /** Follows the full view while the person has not moved the camera; keeps the zoom figure current either way. */
  private refit(): void {
    const hull = this.options.projectMode ? this.layout.hulls[0] : undefined
    const full = hull === undefined
      ? fitAllCamera(this.layout.bounds, this.viewport.width, this.viewport.height)
      : snapCamera(hull, this.viewport, 0)
    if (full === null) return
    this.fitScale = full.s
    this.maxScale = maxScaleFor(this.layout.hulls, this.viewport, full.s)
    if (this.fitted) {
      this.stopAnimation()
      this.camera = { ...full }
    }
  }

  private resized(width: number, height: number): void {
    this.viewport = { width, height }
    this.refit()
    // The surface draws right after this, inside the same call; publish once it has.
    queueMicrotask(() => {
      if (this.keyed) this.pointAgain()
      else this.findHoverAgain()
      this.publish()
    })
  }

  private publish(): void {
    this.options.onState?.(this.state())
  }

  private dotPx(dot: GalaxyDot): number {
    return dotRadiusPx(dot.baseRadius, this.camera.s)
  }

  private frame(ctx: CanvasRenderingContext2D, nowMs: number, width: number, height: number): boolean {
    this.frames += 1
    let moved = false
    let landed = false
    if (this.animation !== null) {
      const at = cameraAt(this.animation, nowMs)
      if (isUsableCamera(at.camera)) this.camera = at.camera
      if (at.done) {
        this.animation = null
        landed = true
      }
      moved = true
    }
    let fading = false
    const fadeMs = reducedMotion() ? 0 : FADE_MS
    for (const fade of this.fades.values()) {
      if (stepFade(fade, nowMs, fadeMs)) fading = true
    }
    if (stepFade(this.searchFade, nowMs, fadeMs)) fading = true
    const drawStart = performance.now()
    this.draw(ctx, width, height)
    const move = this.move
    if (move !== null) {
      move.frameAt.push(nowMs)
      move.drawMs.push(performance.now() - drawStart)
      if (landed && EASED.has(move.via)) this.endMove(false)
    }
    // A wheel, drag or Escape that interrupted the snap leaves the Index in place.
    if (landed && move !== null && move.projectId !== null) this.openProject(move.projectId)
    if (this.markPending && this.meta !== null) {
      this.markPending = false
      performance.mark(this.options.projectMode ? 'runs:project-frame' : 'runs:index-frame', {
        detail: {
          ...this.meta,
          dots: this.counts.dots,
          expected: this.layout.dots.length,
          galaxies: this.layout.hulls.length,
          projects: this.counts.projects,
          labels: this.counts.labels,
          rings: this.counts.rings,
          width,
          height,
          // Each galaxy's center and radius in world units, so a check can tell which project F and
          // double-click should pick without asking the app.
          hulls: this.layout.hulls.map((h) => ({ id: h.id, x: h.cx, y: h.cy, r: galaxyRadiusOf(h), runs: h.totalRuns })),
        },
      })
    }
    if (this.searchMarkPending) {
      this.searchMarkPending = false
      performance.mark('runs:search-frame', {
        detail: { seq: this.search?.seq ?? null, active: this.search !== null, expected: this.search?.runIds.size ?? 0, matched: this.counts.searchMatched, rings: this.counts.searchRings },
      })
    }
    const moving = this.animation !== null || fading
    // Hover is a React concern: tell it after the frame, never inside one.
    if (moved) {
      queueMicrotask(() => {
        if (!this.keyed) this.findHoverAgain()
        else if (this.animation === null) this.tellHover('key')
      })
    }
    if (!moving) {
      queueMicrotask(() => {
        this.publish()
      })
    }
    return moving
  }

  private draw(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    const palette = this.options.palette
    const { s, ox, oy } = projection(this.camera, this.viewport)
    ctx.clearRect(0, 0, width, height)

    // A faint world grid, 80 px, moving with the camera.
    ctx.strokeStyle = palette.grid
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let x = ((ox % GRID_STEP_PX) + GRID_STEP_PX) % GRID_STEP_PX; x < width; x += GRID_STEP_PX) {
      ctx.moveTo(Math.round(x) + 0.5, 0)
      ctx.lineTo(Math.round(x) + 0.5, height)
    }
    for (let y = ((oy % GRID_STEP_PX) + GRID_STEP_PX) % GRID_STEP_PX; y < height; y += GRID_STEP_PX) {
      ctx.moveTo(0, Math.round(y) + 0.5)
      ctx.lineTo(width, Math.round(y) + 0.5)
    }
    ctx.stroke()

    // Edge crosshairs, fixed to the window's corners.
    ctx.strokeStyle = palette.crosshair
    ctx.beginPath()
    for (const [cx, cy] of [
      [CROSSHAIR_INSET_PX, CROSSHAIR_INSET_PX],
      [width - CROSSHAIR_INSET_PX, CROSSHAIR_INSET_PX],
      [CROSSHAIR_INSET_PX, height - CROSSHAIR_INSET_PX],
      [width - CROSSHAIR_INSET_PX, height - CROSSHAIR_INSET_PX],
    ] as const) {
      const x = Math.round(cx) + 0.5
      const y = Math.round(cy) + 0.5
      ctx.moveTo(x - CROSSHAIR_ARM_PX, y)
      ctx.lineTo(x + CROSSHAIR_ARM_PX, y)
      ctx.moveTo(x, y - CROSSHAIR_ARM_PX)
      ctx.lineTo(x, y + CROSSHAIR_ARM_PX)
    }
    ctx.stroke()

    // Dashed hulls, [4, 5]: they never move with a filter.
    const hulls = this.layout.hulls
    const onScreen: boolean[] = []
    ctx.setLineDash([4, 5])
    ctx.strokeStyle = palette.hull
    ctx.beginPath()
    for (const hull of hulls) {
      const x = ox + hull.cx * s
      const y = oy + hull.cy * s
      const r = hull.r * s
      const shown = x + r >= 0 && y + r >= 0 && x - r <= width && y - r <= height
      onScreen.push(shown)
      if (!shown || r < HULL_MIN_PX) continue
      ctx.moveTo(x + r, y)
      ctx.arc(x, y, r, 0, FULL_TURN)
    }
    ctx.stroke()
    ctx.setLineDash([])

    // Dots: one path per color and alpha step. A faded run leaves a gray ghost. Under a search,
    // the color gives way to one gray (`t` is how far): white for a match, `--rx-dim-dot` for the rest.
    const search = this.search
    const t = this.searchFade.alpha
    const keep = 1 - t
    this.buckets.clear()
    let dots = 0
    let subAgentRunsOnScreen = 0
    let searchMatched = 0
    const matchedOnScreen: { x: number; y: number; r: number }[] = []
    const ringed: { x: number; y: number; r: number }[] = []
    for (const dot of this.layout.dots) {
      const matched = search?.runIds.has(dot.row.runId) === true
      if (matched) searchMatched += 1
      const x = ox + dot.x * s
      const y = oy + dot.y * s
      const r = this.dotPx(dot)
      if (x < -r || y < -r || x > width + r || y > height + r) continue
      const alpha = this.fadeOf(dot)
      const bright = brightnessOf(dot.ageNorm)
      this.buckets.add(this.modelColors?.get(dot.family) ?? this.colorOf(dot.family), bright * alpha * keep, x, y, r)
      const ghost = alphaStepIndex(bright * 0.35 * (1 - alpha) * keep)
      if (ghost > 0) this.buckets.add(palette.dimDot, Math.max(ghost / 6, 0.5), x, y, r)
      if (t > 0) this.buckets.add(matched ? palette.focus : palette.dimDot, t, x, y, r)
      if (alphaStepIndex(bright * alpha * keep) > 0 || ghost > 0 || alphaStepIndex(t) > 0) dots += 1
      if (alpha >= 0.5 && dot.row.subAgentCount > 0) subAgentRunsOnScreen += 1
      if (matched) matchedOnScreen.push({ x, y, r })
      if (this.matched?.has(dot.row.runId) === true) ringed.push({ x, y, r })
    }
    this.buckets.fill(ctx)

    // Sub-agent satellites: hollow gray rings, only past 1.4x the full view.
    let rings = 0
    let ringRuns = 0
    if (this.fitScale > 0 && s / this.fitScale > RING_ZOOM_MIN) {
      ctx.strokeStyle = RING_STROKE
      ctx.lineWidth = 1
      ctx.beginPath()
      for (const dot of this.layout.dots) {
        const count = satellitesOf(dot.row.subAgentCount)
        if (count === 0 || this.fadeOf(dot) < 0.5) continue
        const x = ox + dot.x * s
        const y = oy + dot.y * s
        const r = this.dotPx(dot)
        if (x < -r || y < -r || x > width + r || y > height + r) continue
        for (let i = 0; i < count; i += 1) {
          const a = i * 1.1 + dot.ageNorm * 9
          const d = r + 4 + i * 0.6
          const rx = x + Math.cos(a) * d
          const ry = y + Math.sin(a) * d
          ctx.moveTo(rx + SATELLITE_PX, ry)
          ctx.arc(rx, ry, SATELLITE_PX, 0, FULL_TURN)
        }
        rings += count
        ringRuns += 1
      }
      ctx.stroke()
    }

    // Label tabs: biggest galaxies first; a tab that would cover another, or sit on a galaxy too
    // small to read, is left out.
    ctx.font = `12px ${palette.fontMono}`
    // The keys' project comes before all of them, however small it is.
    const cursor = this.options.projectMode || !this.keyed ? -1 : hulls.findIndex((hull) => hull.id === this.cursorId)
    const boxes: LabelBox[] = []
    const texts: string[] = []
    const stems: { x: number; top: number }[] = []
    for (const [i, hull] of hulls.entries()) {
      const text = labelText(hull.name, hull.visibleRuns, hull.totalRuns)
      let textWidth = this.labelWidths.get(text)
      if (textWidth === undefined) {
        textWidth = ctx.measureText(text).width
        this.labelWidths.set(text, textWidth)
      }
      const w = textWidth + 14
      const x = ox + hull.cx * s
      const top = oy + (hull.cy - hull.r) * s
      texts.push(text)
      stems.push({ x, top })
      const labelled = !this.options.projectMode && onScreen[i] === true && (hull.r * s >= LABEL_MIN_HULL_PX || i === cursor)
      boxes.push(labelled ? { x: x - w / 2, y: top - TAB_STEM_PX - TAB_HEIGHT_PX, w, h: TAB_HEIGHT_PX } : OFF_FIELD)
    }
    const order = [...boxes.keys()]
    if (cursor > 0) order.unshift(...order.splice(cursor, 1))
    const placed = placeLabels(order.map((i) => boxes[i] ?? OFF_FIELD), width, height)
    const shown: boolean[] = []
    for (const [at, i] of order.entries()) shown[i] = placed[at] === true
    let labels = 0
    ctx.lineWidth = 1
    for (const [i, box] of boxes.entries()) {
      if (shown[i] !== true) continue
      const stem = stems[i]
      const text = texts[i]
      if (stem === undefined || text === undefined) continue
      labels += 1
      const bx = Math.round(box.x) + 0.5
      const by = Math.round(box.y) + 0.5
      ctx.strokeStyle = i === cursor ? palette.focus : palette.borderStrong
      ctx.beginPath()
      ctx.moveTo(Math.round(stem.x) + 0.5, by + TAB_HEIGHT_PX)
      ctx.lineTo(Math.round(stem.x) + 0.5, stem.top)
      ctx.stroke()
      ctx.fillStyle = palette.panel
      ctx.beginPath()
      ctx.roundRect(bx, by, Math.round(box.w), TAB_HEIGHT_PX, 3)
      ctx.fill()
      ctx.stroke()
      ctx.fillStyle = palette.fg
      ctx.fillText(text, bx + 7, by + 14)
    }

    // The keys' project: one solid white ring outside its dashed hull.
    const pointed = hulls[cursor]
    if (pointed !== undefined) {
      const x = ox + pointed.cx * s
      const y = oy + pointed.cy * s
      const r = Math.max(KEY_RING_MIN_PX, pointed.r * s + KEY_RING_GAP_PX)
      ctx.strokeStyle = palette.focus
      ctx.lineWidth = KEY_RING_PX
      ctx.beginPath()
      ctx.moveTo(x + r, y)
      ctx.arc(x, y, r, 0, FULL_TURN)
      ctx.stroke()
      ctx.lineWidth = 1
    }

    // Search matches: a white ring each, dotR + 3, 1.5 px, faded in with the gray.
    let searchRings = 0
    if (search !== null && t > 0 && matchedOnScreen.length > 0) {
      ctx.strokeStyle = palette.focus
      ctx.lineWidth = 1.5
      ctx.globalAlpha = t
      ctx.beginPath()
      for (const m of matchedOnScreen) {
        ctx.moveTo(m.x + m.r + 3, m.y)
        ctx.arc(m.x, m.y, m.r + 3, 0, FULL_TURN)
      }
      ctx.stroke()
      ctx.globalAlpha = 1
      searchRings = matchedOnScreen.length
    }

    // Runs matched from outside the field, such as a trend chart's day: the same ring, colors kept.
    if (ringed.length > 0) {
      ctx.strokeStyle = palette.focus
      ctx.lineWidth = 1.5
      ctx.beginPath()
      for (const m of ringed) {
        ctx.moveTo(m.x + m.r + 3, m.y)
        ctx.arc(m.x, m.y, m.r + 3, 0, FULL_TURN)
      }
      ctx.stroke()
    }

    // The hovered run: one white ring, dotR + 3, 1.5 px.
    let hoverRings = 0
    if (this.hover !== null) {
      ctx.strokeStyle = palette.focus
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.arc(ox + this.hover.x * s, oy + this.hover.y * s, this.dotPx(this.hover) + 3, 0, FULL_TURN)
      ctx.stroke()
      hoverRings = 1
    }

    if (!this.options.projectMode) this.drawSnapHud(ctx, s, ox, oy)

    this.counts = { projects: onScreen.filter(Boolean).length, labels, dots, rings, ringRuns, subAgentRunsOnScreen, hoverRings, searchMatched, searchRings, matchedRings: ringed.length }
  }

  /**
   * The snap HUD: above 1.6x and more than 8% from the snap of the project F
   * would pick, white corner brackets around that project, and the badge placed above the
   * top-left one.
   * It hides while the camera eases, so a snap does not flash a badge on its way past.
   */
  private snapHudTarget(s: number): number | null {
    if (this.animation !== null || this.fitScale <= 0) return null
    const i = fSnapTarget(this.layout.hulls, this.camera.x, this.camera.y)
    const hull = i === null ? undefined : this.layout.hulls[i]
    const snap = hull === undefined ? null : snapCamera(hull, this.viewport, this.fitScale)
    return snap !== null && hudShows(s, this.fitScale, snap.s) ? i : null
  }

  private drawSnapHud(ctx: CanvasRenderingContext2D, s: number, ox: number, oy: number): void {
    // The galaxy keeps its own tab too: the badge has no run count, and a filter's `visible / total`
    // lives on the tab.
    this.hudTarget = this.snapHudTarget(s)
    const hull = this.hudTarget === null ? undefined : this.layout.hulls[this.hudTarget]
    if (hull !== undefined) {
      const x = ox + hull.cx * s
      const y = oy + hull.cy * s
      const h = galaxyRadiusOf(hull) * BRACKET_PAD * s
      ctx.strokeStyle = this.options.palette.focus
      ctx.lineWidth = 1.5
      ctx.beginPath()
      for (const [sx, sy] of [
        [-1, -1],
        [1, -1],
        [-1, 1],
        [1, 1],
      ] as const) {
        const cx = x + sx * h
        const cy = y + sy * h
        ctx.moveTo(cx, cy - sy * BRACKET_ARM_PX)
        ctx.lineTo(cx, cy)
        ctx.lineTo(cx - sx * BRACKET_ARM_PX, cy)
      }
      ctx.stroke()
      this.options.placeSnapBadge?.(x - h, y - h - BADGE_RISE_PX)
    }
    const text = zoomText(this.zoom())
    const key = hull === undefined ? '' : `${hull.id}\n${text}`
    if (key === this.hudKey) return
    this.hudKey = key
    const hud: SnapHudView | null = hull === undefined ? null : { projectId: hull.id, name: hull.name, zoomText: text }
    queueMicrotask(() => {
      this.options.onSnapHud?.(hud)
    })
  }

  /** The dot under the pointer's last place, looked up again: after a zoom, a pan, a resize or a new view. */
  private findHoverAgain(): void {
    if (this.pointer === null || this.press !== null) return
    this.setHover(this.hitAt(this.pointer.x, this.pointer.y))
  }

  private hitAt(x: number, y: number): GalaxyDot | null {
    return this.grid.queryPoint(
      x,
      y,
      this.camera,
      this.viewport,
      (dot) => this.dotPx(dot),
      (dot) => this.fadeOf(dot) >= 0.5,
    )
  }

  private setHover(dot: GalaxyDot | null): void {
    if (dot === this.hover) return
    this.hover = dot
    // The frame this wakes publishes the new state once it has drawn the ring.
    this.surface.wake()
    this.tellHover('pointer')
  }

  private tellHover(via: HoverVia): void {
    if (this.options.onHoverRun === undefined) return
    if (this.hover === null) {
      this.options.onHoverRun(null, null, via)
      return
    }
    const rect = this.canvas.getBoundingClientRect()
    const at = toScreen(this.camera, this.viewport, this.hover.x, this.hover.y)
    this.options.onHoverRun(this.hover.row, { x: rect.left + at.x, y: rect.top + at.y }, via)
  }

  /** Where the arrow keys can stop: every project on the Index, every run on show in Project. */
  private stops(): readonly Stop[] {
    if (this.options.projectMode !== true) return this.layout.hulls.map((hull) => ({ id: hull.id, x: hull.cx, y: hull.cy }))
    return this.layout.dots.filter((dot) => dot.visible).map((dot) => ({ id: dot.row.runId, x: dot.x, y: dot.y }))
  }

  /** Where the keys begin: the newest run, or the project F would pick. */
  private firstStop(): number {
    return this.options.projectMode === true ? 0 : (fSnapTarget(this.layout.hulls, this.camera.x, this.camera.y) ?? 0)
  }

  /** Moves the keys' ring one stop. The first arrow after the pointer only shows where the keys are. False with nothing to go to. */
  private travel(key: Arrow | 'Home' | 'End'): boolean {
    const stops = this.stops()
    if (stops.length === 0) return false
    const from = stops.findIndex((stop) => stop.id === this.cursorId)
    if (key === 'Home') this.point(0)
    else if (key === 'End') this.point(stops.length - 1)
    else if (from < 0) this.point(this.firstStop())
    else this.point(this.keyed ? (nextStop(stops, from, key) ?? from) : from)
    return true
  }

  /** Puts the keys on stop `i`, brings it into view, and gives it the ring and the tooltip. */
  private point(i: number): void {
    const stop = this.stops()[i]
    if (stop === undefined) return
    this.keyed = true
    this.pointer = null
    this.cursorId = stop.id
    this.bringIntoView(stop)
    this.hover = this.options.projectMode === true ? (this.layout.dots.find((dot) => dot.row.runId === stop.id) ?? null) : null
    this.surface.wake()
    // While the camera moves the card would trail its dot: the frame that lands shows it.
    if (this.animation === null) this.tellHover('key')
    else this.options.onHoverRun?.(null, null, 'key')
    const galaxy = this.galaxies.find((g) => g.project.id === stop.id)
    if (this.hover !== null) this.options.onKeyTarget?.({ kind: 'run', id: stop.id, row: this.hover.row })
    else if (galaxy !== undefined) this.options.onKeyTarget?.({ kind: 'project', id: stop.id, galaxy })
  }

  /** The same stop after a new view or a resize; the first one when it is gone. An empty view keeps the place for the next. */
  private pointAgain(): void {
    const stops = this.stops()
    if (stops.length === 0) {
      this.setHover(null)
      this.options.onKeyTarget?.(null)
      return
    }
    const at = stops.findIndex((stop) => stop.id === this.cursorId)
    this.point(at < 0 ? this.firstStop() : at)
  }

  /** Pans to a stop off the field, or too near its edge. The scale stays. */
  private bringIntoView(stop: Stop): void {
    if (this.fitted) return
    const { width, height } = this.viewport
    const at = toScreen(this.animation?.to ?? this.camera, this.viewport, stop.x, stop.y)
    if (at.x >= KEY_EDGE_PX && at.y >= KEY_EDGE_PX && at.x <= width - KEY_EDGE_PX && at.y <= height - KEY_EDGE_PX) return
    this.fitted = false
    this.fly({ x: stop.x, y: stop.y, s: this.camera.s }, 'arrow', null)
  }

  /** Enter: opens the project or the run the keys are on, as a double-click or a click does. */
  private openPointed(): boolean {
    if (!this.keyed) return false
    if (this.options.projectMode === true) {
      if (this.hover === null) return false
      this.options.onClickRun?.(this.hover.row)
      return true
    }
    const i = this.layout.hulls.findIndex((hull) => hull.id === this.cursorId)
    return i >= 0 && this.snapTo(i, 'enter')
  }

  private listen(): void {
    const canvas = this.canvas
    const on = <K extends keyof HTMLElementEventMap>(type: K, handler: (event: HTMLElementEventMap[K]) => void, options?: AddEventListenerOptions) => {
      canvas.addEventListener(type, handler, options)
      this.cleanups.push(() => {
        canvas.removeEventListener(type, handler, options)
      })
    }

    on('pointerleave', () => {
      if (this.press !== null) return
      this.pointer = null
      if (!this.keyed) this.setHover(null)
    })
    if (this.options.still) {
      on('pointermove', (event) => {
        this.pointer = { x: event.offsetX, y: event.offsetY }
        this.findHoverAgain()
      })
      return
    }

    on(
      'wheel',
      (event) => {
        // A trackpad pinch arrives as a wheel with ctrlKey; either way it zooms the field, not the page.
        event.preventDefault()
        this.releaseKeys()
        if (this.fitScale <= 0 || this.layout.dots.length === 0) return
        this.stopAnimation()
        this.track('wheel')
        this.fitted = false
        // From the full view in to past the deepest snap (./snap.ts).
        this.camera = zoomAt(this.camera, this.viewport, event.offsetX, event.offsetY, event.deltaY, this.fitScale, this.maxScale)
        this.pointer = { x: event.offsetX, y: event.offsetY }
        this.findHoverAgain()
        this.surface.wake()
      },
      { passive: false },
    )
    on('pointerdown', (event) => {
      if (event.button !== 0) return
      this.releaseKeys()
      this.press = { x: event.clientX, y: event.clientY, camera: { ...this.camera }, moved: false }
      canvas.setPointerCapture(event.pointerId)
    })
    on('pointerup', (event) => {
      const press = this.press
      this.press = null
      if (press === null) return
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId)
      this.pointer = { x: event.offsetX, y: event.offsetY }
      this.pressMoved = press.moved
      if (press.moved && this.move?.via === 'drag') this.endMove(false)
      if (!press.moved) {
        const hit = this.hitAt(event.offsetX, event.offsetY)
        if (hit !== null) this.options.onClickRun?.(hit.row)
      }
      this.findHoverAgain()
    })
    on('pointercancel', () => {
      this.press = null
      if (this.move?.via === 'drag') this.endMove(true)
    })
    on('pointermove', (event) => {
      const press = this.press
      if (press !== null) {
        const dx = event.clientX - press.x
        const dy = event.clientY - press.y
        if (!press.moved && Math.hypot(dx, dy) < CLICK_SLOP_PX) return
        press.moved = true
        this.stopAnimation()
        this.track('drag')
        this.fitted = false
        this.camera = panFrom(press.camera, dx, dy)
        this.setHover(null)
        this.surface.wake()
        return
      }
      const still = this.pointerClient === null || (this.pointerClient.x === event.clientX && this.pointerClient.y === event.clientY)
      this.pointerClient = { x: event.clientX, y: event.clientY }
      // The page moved under a pointer nobody touched: the keys keep the ring.
      if (this.keyed && still) return
      this.releaseKeys()
      this.pointer = { x: event.offsetX, y: event.offsetY }
      this.setHover(this.hitAt(event.offsetX, event.offsetY))
    })
    // Focus from the keyboard shows where the keys are; focus from a press does not.
    on('focus', () => {
      if (!canvas.matches(':focus-visible')) return
      this.keyed = true
      this.pointAgain()
    })
    on('blur', () => {
      this.releaseKeys()
    })
    // Tab is never taken, so it always leaves the canvas.
    on('keydown', (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      let taken = false
      if (isArrow(event.key) || event.key === 'Home' || event.key === 'End') taken = this.travel(event.key)
      // Not a held Enter: the one that opened a project would go on to open a run in it.
      else if (event.key === 'Enter' && !event.repeat) taken = this.openPointed()
      if (taken) event.preventDefault()
    })
    // In Project the shell owns Escape, even after a zoom or pan.
    if (this.options.projectMode) return
    // Double-click snaps to the project under the pointer, even when another is nearer the center.
    on('dblclick', (event) => {
      if (this.pressMoved || this.fitScale <= 0) return
      const at = toWorld(this.camera, this.viewport, event.offsetX, event.offsetY)
      const i = hullUnder(this.layout.hulls, at.x, at.y, this.camera.s)
      if (i !== null) this.snapTo(i, 'dblclick')
    })

    // F and Esc, unless a field, a dialog (the ⌘K palette among them) or a modified key has them.
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [role="dialog"]') !== null)) return
      if (!canvas.isConnected || isEmptyViewport(this.viewport)) return
      if (event.key === 'f' || event.key === 'F') {
        if (this.snapNearest()) event.preventDefault()
      } else if (event.key === 'Escape') {
        if (this.zoomOut()) event.preventDefault()
      }
    }
    window.addEventListener('keydown', onKey)
    this.cleanups.push(() => {
      window.removeEventListener('keydown', onKey)
    })
  }
}
