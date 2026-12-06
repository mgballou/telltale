// `GalaxyField` in `mode='index'`: every project's
// galaxy on RendererCore, one dot per run. It grew out of
// routes/canvas-bench-scene.ts.
//
// Everything that changes per frame lives on this object, outside React.
// React hears only when the hovered run changes; the field's counts go to `onState` once it comes
// to rest, and each new view's first frame sets a `runs:index-frame` mark, so a check can read
// what was drawn without a test hook.
//
// F, double-click, Esc, the snap HUD and the snap ease are not built yet; this file wires only the
// wheel zoom and drag pan that let a person reach the 1.4x ring threshold.

import {
  ArcBuckets,
  CanvasSurface,
  HitGrid,
  alphaStepIndex,
  cameraAt,
  isUsableCamera,
  panFrom,
  projection,
  restingFade,
  retarget,
  stepFade,
  zoomAt,
} from '../canvas'
import type { Camera2D, CameraAnimation, FadeState, Viewport } from '../canvas'
import type { IndexRow, IndexView } from '../reader/api'
import { ALL_TOKENS } from '../tokens/tokens'
import { SWATCH_TOKEN, modelSwatchOf } from '../tokens/model-swatch'
import type { ModelSwatch } from '../tokens/model-swatch'
import { brightnessOf, dotRadiusPx, fitAllCamera, labelText, layoutGalaxies, placeLabels, satellitesOf } from './layout'
import type { GalaxyDot, GalaxyLayout, LabelBox } from './layout'

/** Sub-agent rings draw past this zoom over the full view (`--rx-ring-zoom-min`). */
export const RING_ZOOM_MIN = 1.4
/** Wheel zoom stays between these multiples of the full view. */
export const MIN_ZOOM = 0.6
export const MAX_ZOOM = 40
/** A press that moves less than this many px is a click, not a drag. */
const CLICK_SLOP_PX = 3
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
  /** White hover rings drawn: 0 or 1. */
  readonly hoverRings: number
  /** Scale over the full view's scale. */
  readonly zoom: number
  readonly camera: { readonly x: number; readonly y: number; readonly s: number }
  readonly frames: number
}

/** Rides along with a view into its `runs:index-frame` mark. */
export interface ViewMeta {
  readonly range: string
  readonly indexVersion: number
  readonly scanning: boolean
}

export interface GalaxySceneOptions {
  readonly palette: GalaxyPalette
  /** The hovered run changed; `anchor` is in window coordinates. */
  readonly onHoverRun?: (run: IndexRow | null, anchor: { readonly x: number; readonly y: number } | null) => void
  /** Project mode opens Record; the Index passes none, so a click opens nothing. */
  readonly onClickRun?: (run: IndexRow) => void
  readonly onState?: (state: GalaxyFieldState) => void
}

export class GalaxyScene {
  private readonly options: GalaxySceneOptions
  private readonly canvas: HTMLCanvasElement
  private readonly surface: CanvasSurface
  private readonly buckets = new ArcBuckets()
  private readonly grid = new HitGrid<GalaxyDot>()
  private readonly colorOfFamily = new Map<string, string>()
  private readonly labelWidths = new Map<string, number>()
  private layout: GalaxyLayout = { hulls: [], dots: [], bounds: null }
  private fades = new Map<string, FadeState>()
  private meta: ViewMeta | null = null
  private markPending = false
  private viewport: Viewport = { width: 0, height: 0 }
  private camera: Camera2D = { x: 0, y: 0, s: 1 }
  private fitScale = 1
  private animation: CameraAnimation | null = null
  /** The camera follows the full view across resizes and new views until the person zooms or pans. */
  private fitted = true
  private hover: GalaxyDot | null = null
  /** The pointer's last place over the canvas, in canvas px, so hover can be found again after the camera moves. */
  private pointer: { readonly x: number; readonly y: number } | null = null
  private press: { readonly x: number; readonly y: number; readonly camera: Camera2D; moved: boolean } | null = null
  private counts: Omit<GalaxyFieldState, 'width' | 'height' | 'galaxies' | 'hovered' | 'zoom' | 'camera' | 'frames' | 'expected' | 'visibleExpected'> = {
    projects: 0,
    labels: 0,
    dots: 0,
    rings: 0,
    ringRuns: 0,
    subAgentRunsOnScreen: 0,
    hoverRings: 0,
  }
  private frames = 0
  private readonly cleanups: (() => void)[] = []

  constructor(canvas: HTMLCanvasElement, options: GalaxySceneOptions) {
    this.canvas = canvas
    this.options = options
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
    this.surface.destroy()
  }

  /**
   * Shows a new reply. `refit` sends the camera back to the full view (a new range); otherwise it
   * stays where the person left it, and follows the full view only if they have not moved it.
   * A run whose `visible` flips fades over 180 ms from wherever its alpha is.
   */
  setView(view: IndexView | null, meta: ViewMeta, refit: boolean): void {
    const nowMs = performance.now()
    this.layout = layoutGalaxies(view?.projectGalaxies ?? [])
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
    this.findHoverAgain()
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
      zoom: this.fitScale > 0 ? this.camera.s / this.fitScale : 0,
      camera: { x: this.camera.x, y: this.camera.y, s: this.camera.s },
      frames: this.frames,
    }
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
    const full = fitAllCamera(this.layout.bounds, this.viewport.width, this.viewport.height)
    if (full === null) return
    this.fitScale = full.s
    if (this.fitted) {
      this.camera = { ...full }
      this.animation = null
    }
  }

  private resized(width: number, height: number): void {
    this.viewport = { width, height }
    this.refit()
    // The surface draws right after this, inside the same call; publish once it has.
    queueMicrotask(() => {
      this.findHoverAgain()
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
    if (this.animation !== null) {
      const at = cameraAt(this.animation, nowMs)
      if (isUsableCamera(at.camera)) this.camera = at.camera
      if (at.done) this.animation = null
      moved = true
    }
    let fading = false
    for (const fade of this.fades.values()) {
      if (stepFade(fade, nowMs)) fading = true
    }
    this.draw(ctx, width, height)
    if (this.markPending && this.meta !== null) {
      this.markPending = false
      performance.mark('runs:index-frame', {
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
        },
      })
    }
    const moving = this.animation !== null || fading
    // Hover is a React concern: tell it after the frame, never inside one.
    if (moved) {
      queueMicrotask(() => {
        this.findHoverAgain()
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

    // Dots: one path per color and alpha step. A faded run leaves a gray ghost.
    this.buckets.clear()
    let dots = 0
    let subAgentRunsOnScreen = 0
    for (const dot of this.layout.dots) {
      const x = ox + dot.x * s
      const y = oy + dot.y * s
      const r = this.dotPx(dot)
      if (x < -r || y < -r || x > width + r || y > height + r) continue
      const alpha = this.fadeOf(dot)
      const bright = brightnessOf(dot.ageNorm)
      this.buckets.add(this.colorOf(dot.family), bright * alpha, x, y, r)
      const ghost = alphaStepIndex(bright * 0.35 * (1 - alpha))
      if (ghost > 0) this.buckets.add(palette.dimDot, Math.max(ghost / 6, 0.5), x, y, r)
      if (alphaStepIndex(bright * alpha) > 0 || ghost > 0) dots += 1
      if (alpha >= 0.5 && dot.row.subAgentCount > 0) subAgentRunsOnScreen += 1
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
      const labelled = onScreen[i] === true && hull.r * s >= LABEL_MIN_HULL_PX
      boxes.push(labelled ? { x: x - w / 2, y: top - TAB_STEM_PX - TAB_HEIGHT_PX, w, h: TAB_HEIGHT_PX } : { x: -1e9, y: -1e9, w: 0, h: 0 })
    }
    const shown = placeLabels(boxes, width, height)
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
      ctx.strokeStyle = palette.borderStrong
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

    this.counts = { projects: onScreen.filter(Boolean).length, labels, dots, rings, ringRuns, subAgentRunsOnScreen, hoverRings }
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
    if (this.options.onHoverRun !== undefined) {
      if (dot === null) {
        this.options.onHoverRun(null, null)
      } else {
        const rect = this.canvas.getBoundingClientRect()
        const { s, ox, oy } = projection(this.camera, this.viewport)
        this.options.onHoverRun(dot.row, { x: rect.left + ox + dot.x * s, y: rect.top + oy + dot.y * s })
      }
    }
  }

  private listen(): void {
    const canvas = this.canvas
    const on = <K extends keyof HTMLElementEventMap>(type: K, handler: (event: HTMLElementEventMap[K]) => void, options?: AddEventListenerOptions) => {
      canvas.addEventListener(type, handler, options)
      this.cleanups.push(() => {
        canvas.removeEventListener(type, handler, options)
      })
    }

    on(
      'wheel',
      (event) => {
        // A trackpad pinch arrives as a wheel with ctrlKey; either way it zooms the field, not the page.
        event.preventDefault()
        if (this.fitScale <= 0 || this.layout.dots.length === 0) return
        this.animation = null
        this.fitted = false
        this.camera = zoomAt(this.camera, this.viewport, event.offsetX, event.offsetY, event.deltaY, this.fitScale * MIN_ZOOM, this.fitScale * MAX_ZOOM)
        this.pointer = { x: event.offsetX, y: event.offsetY }
        this.findHoverAgain()
        this.surface.wake()
      },
      { passive: false },
    )
    on('pointerdown', (event) => {
      if (event.button !== 0) return
      this.press = { x: event.clientX, y: event.clientY, camera: { ...this.camera }, moved: false }
      canvas.setPointerCapture(event.pointerId)
    })
    on('pointerup', (event) => {
      const press = this.press
      this.press = null
      if (press === null) return
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId)
      this.pointer = { x: event.offsetX, y: event.offsetY }
      if (!press.moved) {
        const hit = this.hitAt(event.offsetX, event.offsetY)
        if (hit !== null) this.options.onClickRun?.(hit.row)
      }
      this.findHoverAgain()
    })
    on('pointercancel', () => {
      this.press = null
    })
    on('pointermove', (event) => {
      const press = this.press
      if (press !== null) {
        const dx = event.clientX - press.x
        const dy = event.clientY - press.y
        if (!press.moved && Math.hypot(dx, dy) < CLICK_SLOP_PX) return
        press.moved = true
        this.animation = null
        this.fitted = false
        this.camera = panFrom(press.camera, dx, dy)
        this.setHover(null)
        this.surface.wake()
        return
      }
      this.pointer = { x: event.offsetX, y: event.offsetY }
      this.setHover(this.hitAt(event.offsetX, event.offsetY))
    })
    on('pointerleave', () => {
      if (this.press !== null) return
      this.pointer = null
      this.setHover(null)
    })
  }
}
