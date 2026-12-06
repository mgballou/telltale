// The canvas bench's field: generated dots on RendererCore, with zoom,
// drag, hover, F and double-click snap, Esc and source fade, and a fixed bench sequence.
// It is for `node scripts/app-check.mjs canvas-bench`, not a screen: the Index draws the
// real galaxy. It has no snap brackets, tooltip or day strip.
//
// Everything that changes per frame lives on this object, outside React.
// React hears only when the hovered dot changes and when the field comes to rest.

import {
  ArcBuckets,
  CanvasSurface,
  HitGrid,
  alphaStepIndex,
  cameraAt,
  fitBox,
  flyTo,
  isUsableCamera,
  panFrom,
  projection,
  retarget,
  stepFade,
  zoomAt,
} from '../canvas'
import type { Camera2D, CameraAnimation, Viewport } from '../canvas'
import { ALL_TOKENS } from '../tokens/tokens'
import { BENCH_PHASES } from './canvas-bench-ids'
import type { BenchPhase, BenchPhaseResult, BenchResult, BenchState } from './canvas-bench-ids'
import { WORLD_FIT, generateBenchData } from './canvas-bench-data'
import type { BenchData, BenchProject, BenchRun } from './canvas-bench-data'

function token(name: string): string {
  const found = ALL_TOKENS.find((t) => t.name === name)
  if (found === undefined) throw new Error(`No token ${name}`)
  return found.value
}

const GRID_LINE = token('--rx-grid-line')
const HULL = token('--rx-hull-stroke')
const DIM_DOT = token('--rx-dim-dot')
const FOCUS = token('--rx-focus-ring')
const PANEL = token('--rx-bg-panel')
const BORDER_STRONG = token('--rx-border-strong')
const FG = token('--rx-fg')
const FONT_MONO = token('--rx-font-mono')
const DOT_ZOOM_EXP = Number.parseFloat(token('--rx-dot-zoom-exp'))
const RING_ZOOM_MIN = Number.parseFloat(token('--rx-ring-zoom-min'))
const SNAP_FIT_MULT = Number.parseFloat(token('--rx-snap-fit-mult'))
const RING_STROKE = 'rgba(170, 176, 188, 0.55)'
const GRID_STEP_PX = 80
const FULL_TURN = Math.PI * 2

/** The source the bench fades out. */
const FADED_SOURCE = 'dana-mbp'

export interface BenchSceneOptions {
  readonly runs: number
  /** Wire wheel, drag, hover and the F and Esc keys. The 0 x 0 probe takes none. */
  readonly interactive: boolean
  readonly onHover?: (id: string | null) => void
  /** The field came to rest, resized, or changed its hovered dot. */
  readonly onState?: (state: BenchState) => void
}

const average = (values: readonly number[]): number => values.reduce((sum, v) => sum + v, 0) / Math.max(1, values.length)
const p95 = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length * 0.95)] ?? 0
const round = (value: number, digits: number): number => Number(value.toFixed(digits))

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms))
}

export class BenchScene {
  private readonly options: BenchSceneOptions
  private readonly data: BenchData
  private readonly canvas: HTMLCanvasElement
  private readonly buckets = new ArcBuckets()
  private readonly grid = new HitGrid<BenchRun>()
  private readonly sourceOn = new Map<string, boolean>()
  private readonly surface: CanvasSurface
  private viewport: Viewport = { width: 0, height: 0 }
  private camera: Camera2D = { x: 0, y: 0, s: 1 }
  private animation: CameraAnimation | null = null
  /** The camera follows the full view across resizes until the person zooms, pans or snaps. */
  private fitted = true
  private hover: BenchRun | null = null
  private drag: { readonly x: number; readonly y: number; readonly camera: Camera2D } | null = null
  /** Redraw every frame while a bench phase records. */
  private continuous = false
  private frameTimes: number[] = []
  private drawTimes: number[] = []
  private onScreen = 0
  private frames = 0
  private benchRunning = false
  private readonly cleanups: (() => void)[] = []

  constructor(canvas: HTMLCanvasElement, options: BenchSceneOptions) {
    this.canvas = canvas
    this.options = options
    this.data = generateBenchData(options.runs)
    this.grid.rebuild(this.data.runs, (run) => run)
    if (options.interactive) this.listen()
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

  get running(): boolean {
    return this.benchRunning
  }

  /** Esc: back to the full view. */
  fitAll(): void {
    const target = this.fullView()
    if (target === null) return
    this.fitted = true
    this.fly(target)
  }

  /** F and double-click: fit one project at 2.5x its radius. */
  snap(project: BenchProject): void {
    const target = this.projectView(project)
    if (target === null) return
    this.fitted = false
    this.fly(target)
  }

  /** Shows or hides a source's runs over the 180 ms fade. */
  setSource(source: string, on: boolean, nowMs: number = performance.now()): void {
    this.sourceOn.set(source, on)
    for (const project of this.data.projects) {
      let visible = 0
      for (const run of project.runs) {
        const shown = this.sourceOn.get(run.source) ?? true
        if (shown) visible += 1
        const target = shown ? 1 : 0
        retarget(run.fade, target, nowMs)
      }
      project.visible = visible
    }
    this.surface.wake()
  }

  /**
   * Plays the fixed sequence: full view, snap, Esc, snap, source fade, deep zoom. Each
   * phase redraws every frame and reports frames per second, the frame p95 and the JS draw time.
   */
  async runBench(): Promise<BenchResult> {
    if (this.benchRunning) throw new Error('A bench is already running')
    this.benchRunning = true
    const phases: BenchPhaseResult[] = []
    try {
      this.continuous = true
      for (const phase of BENCH_PHASES) {
        this.frameTimes = []
        this.drawTimes = []
        this.startPhase(phase)
        this.surface.wake()
        await sleep(phase.ms)
        phases.push(this.phaseResult(phase))
      }
    } finally {
      this.continuous = false
      this.setSource(FADED_SOURCE, true)
      for (const run of this.data.runs) run.fade.alpha = run.fade.target
      this.benchRunning = false
      this.surface.wake()
    }
    const size = this.surface.size
    return { runs: this.data.runs.length, width: size.width, height: size.height, dpr: size.dpr, phases }
  }

  state(): BenchState {
    const size = this.surface.size
    return {
      runs: this.data.runs.length,
      width: size.width,
      height: size.height,
      dpr: size.dpr,
      backingWidth: this.canvas.width,
      backingHeight: this.canvas.height,
      camera: { x: this.camera.x, y: this.camera.y, s: this.camera.s },
      frames: this.frames,
      hovered: this.hover?.id ?? null,
      probe: this.probe(),
    }
  }

  private startPhase(phase: BenchPhase): void {
    const [webApp, billing] = this.data.projects
    switch (phase.id) {
      case 'full': {
        const target = this.fullView()
        this.fitted = true
        if (target !== null) this.fly(target, 1)
        break
      }
      case 'snap':
        if (webApp !== undefined) this.snap(webApp)
        break
      case 'esc':
        this.fitAll()
        break
      case 'snap-2':
        if (billing !== undefined) this.snap(billing)
        break
      case 'fade':
        this.setSource(FADED_SOURCE, false)
        break
      case 'deep': {
        const target = billing === undefined ? null : this.projectView(billing)
        if (target !== null) {
          this.fitted = false
          this.fly({ ...target, s: target.s * 4 })
        }
        break
      }
    }
  }

  private phaseResult(phase: BenchPhase): BenchPhaseResult {
    const intervals: number[] = []
    for (let i = 1; i < this.frameTimes.length; i += 1) intervals.push((this.frameTimes[i] ?? 0) - (this.frameTimes[i - 1] ?? 0))
    // The first two intervals hold the phase's own start.
    const settled = intervals.slice(2)
    return {
      phase: phase.label,
      frames: this.frameTimes.length,
      fps: settled.length > 0 ? Math.round(1000 / average(settled)) : 0,
      frameP95Ms: round(p95(settled), 1),
      drawAvgMs: round(average(this.drawTimes), 2),
      drawP95Ms: round(p95(this.drawTimes), 2),
      onScreen: this.onScreen,
    }
  }

  private fly(target: Camera2D, durationMs?: number): void {
    const animation = flyTo(this.camera, target, performance.now(), durationMs)
    if (animation === null) return
    this.animation = animation
    this.surface.wake()
  }

  private fullView(): Camera2D | null {
    return fitBox(WORLD_FIT.cx, WORLD_FIT.cy, WORLD_FIT.width, WORLD_FIT.height, this.viewport)
  }

  private projectView(project: BenchProject): Camera2D | null {
    const side = project.r * SNAP_FIT_MULT
    return fitBox(project.cx, project.cy, side, side, this.viewport)
  }

  private nearestProject(): BenchProject | null {
    let best: BenchProject | null = null
    let bestDistance = Number.POSITIVE_INFINITY
    for (const project of this.data.projects) {
      const d = Math.hypot(project.cx - this.camera.x, project.cy - this.camera.y) / project.r
      if (d < bestDistance) {
        bestDistance = d
        best = project
      }
    }
    return best
  }

  /** Screen radius: grows with zoom to the power 0.55, so a zoomed galaxy opens up. */
  private dotRadius(r: number): number {
    return Math.max(0.9, r * Math.pow(this.camera.s, DOT_ZOOM_EXP) * 1.25)
  }

  private resized(width: number, height: number): void {
    this.viewport = { width, height }
    if (this.fitted) {
      const target = this.fullView()
      if (target !== null) {
        this.camera = target
        this.animation = null
      }
    }
    // The surface draws right after this, inside the same call; publish once it has.
    queueMicrotask(() => {
      this.publish()
    })
  }

  private publish(): void {
    this.options.onState?.(this.state())
  }

  private frame(ctx: CanvasRenderingContext2D, nowMs: number, width: number, height: number): boolean {
    const t0 = performance.now()
    this.frames += 1
    this.frameTimes.push(nowMs)
    if (this.animation !== null) {
      const at = cameraAt(this.animation, nowMs)
      if (isUsableCamera(at.camera)) this.camera = at.camera
      if (at.done) this.animation = null
    }
    let fading = false
    for (const run of this.data.runs) {
      if (stepFade(run.fade, nowMs)) fading = true
    }
    this.draw(ctx, width, height)
    this.drawTimes.push(performance.now() - t0)
    const moving = this.animation !== null || fading || this.continuous
    if (!moving) {
      queueMicrotask(() => {
        this.publish()
      })
    }
    return moving
  }

  private draw(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    const { s, ox, oy } = projection(this.camera, this.viewport)
    ctx.clearRect(0, 0, width, height)

    // A faint world grid.
    ctx.strokeStyle = GRID_LINE
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let x = ((ox % GRID_STEP_PX) + GRID_STEP_PX) % GRID_STEP_PX; x < width; x += GRID_STEP_PX) {
      ctx.moveTo(x, 0)
      ctx.lineTo(x, height)
    }
    for (let y = ((oy % GRID_STEP_PX) + GRID_STEP_PX) % GRID_STEP_PX; y < height; y += GRID_STEP_PX) {
      ctx.moveTo(0, y)
      ctx.lineTo(width, y)
    }
    ctx.stroke()

    // Dashed hulls.
    ctx.setLineDash([4, 5])
    ctx.strokeStyle = HULL
    for (const project of this.data.projects) {
      ctx.beginPath()
      ctx.arc(ox + project.cx * s, oy + project.cy * s, project.r * 1.08 * s, 0, FULL_TURN)
      ctx.stroke()
    }
    ctx.setLineDash([])

    // Dots: one path per color and alpha step. A fading dot leaves a gray ghost.
    this.buckets.clear()
    let onScreen = 0
    for (const run of this.data.runs) {
      const x = ox + run.x * s
      const y = oy + run.y * s
      const r = this.dotRadius(run.r)
      if (x < -r || y < -r || x > width + r || y > height + r) continue
      const bright = 1 - 0.62 * run.age
      this.buckets.add(run.color, bright * run.fade.alpha, x, y, r)
      const ghost = alphaStepIndex(bright * 0.35 * (1 - run.fade.alpha))
      if (ghost > 0) this.buckets.add(DIM_DOT, Math.max(ghost / 6, 0.5), x, y, r)
      onScreen += 1
    }
    this.buckets.fill(ctx)
    this.onScreen = onScreen

    // Sub-agent rings, only once zoomed in.
    if (s > RING_ZOOM_MIN) {
      ctx.strokeStyle = RING_STROKE
      ctx.lineWidth = 1
      ctx.beginPath()
      for (const run of this.data.runs) {
        if (run.subAgents === 0 || run.fade.alpha < 0.5) continue
        const x = ox + run.x * s
        const y = oy + run.y * s
        if (x < 0 || y < 0 || x > width || y > height) continue
        const r = this.dotRadius(run.r)
        for (let i = 0; i < run.subAgents; i += 1) {
          const a = i * 1.1 + run.age * 9
          const d = r + 4 + i * 0.6
          const rx = x + Math.cos(a) * d
          const ry = y + Math.sin(a) * d
          ctx.moveTo(rx + 1.8, ry)
          ctx.arc(rx, ry, 1.8, 0, FULL_TURN)
        }
      }
      ctx.stroke()
    }

    // Project labels: "name  total", or "name  visible / total" while a source is off.
    ctx.font = `12px ${FONT_MONO}`
    ctx.lineWidth = 1
    for (const project of this.data.projects) {
      const total = project.runs.length
      const text = project.visible === total ? `${project.name}  ${String(total)}` : `${project.name}  ${String(project.visible)} / ${String(total)}`
      const w = ctx.measureText(text).width + 14
      const x = ox + project.cx * s
      const y = oy + (project.cy - project.r * 1.08) * s
      ctx.fillStyle = PANEL
      ctx.strokeStyle = BORDER_STRONG
      ctx.beginPath()
      ctx.roundRect(x - w / 2, y - 22, w, 20, 4)
      ctx.fill()
      ctx.stroke()
      ctx.fillStyle = FG
      ctx.fillText(text, x - w / 2 + 7, y - 8)
    }

    // The hovered dot's ring.
    if (this.hover !== null) {
      ctx.strokeStyle = FOCUS
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.arc(ox + this.hover.x * s, oy + this.hover.y * s, this.dotRadius(this.hover.r) + 3, 0, FULL_TURN)
      ctx.stroke()
    }
  }

  /** The on-screen dot of the smallest project with the most room around it. */
  private probe(): BenchState['probe'] {
    if (this.surface.empty) return null
    const { s, ox, oy } = projection(this.camera, this.viewport)
    const margin = 24
    const smallest = [...this.data.projects].sort((a, b) => a.runs.length - b.runs.length)[0]
    if (smallest === undefined) return null
    const onScreen = smallest.runs.filter((run) => {
      const x = ox + run.x * s
      const y = oy + run.y * s
      return run.fade.alpha >= 0.5 && x > margin && y > margin && x < this.viewport.width - margin && y < this.viewport.height - margin
    })
    let best: BenchRun | null = null
    let bestRoom = -1
    for (const run of onScreen) {
      let room = Number.POSITIVE_INFINITY
      for (const other of smallest.runs) {
        if (other !== run) room = Math.min(room, Math.hypot(other.x - run.x, other.y - run.y))
      }
      if (room > bestRoom) {
        bestRoom = room
        best = run
      }
    }
    if (best === null) return null
    const rect = this.canvas.getBoundingClientRect()
    return { id: best.id, clientX: rect.left + ox + best.x * s, clientY: rect.top + oy + best.y * s }
  }

  private setHover(run: BenchRun | null): void {
    if (run === this.hover) return
    this.hover = run
    // The frame this wakes publishes the new state once it has drawn the ring.
    this.surface.wake()
    this.options.onHover?.(run?.id ?? null)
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
        event.preventDefault()
        const full = this.fullView()
        if (full === null) return
        this.animation = null
        this.fitted = false
        this.camera = zoomAt(this.camera, this.viewport, event.offsetX, event.offsetY, event.deltaY, full.s * 0.6, full.s * 40)
        this.surface.wake()
      },
      { passive: false },
    )
    on('pointerdown', (event) => {
      this.drag = { x: event.clientX, y: event.clientY, camera: { ...this.camera } }
      canvas.setPointerCapture(event.pointerId)
    })
    on('pointerup', () => {
      this.drag = null
    })
    on('pointermove', (event) => {
      if (this.drag !== null) {
        this.animation = null
        this.fitted = false
        this.camera = panFrom(this.drag.camera, event.clientX - this.drag.x, event.clientY - this.drag.y)
        this.surface.wake()
        return
      }
      this.setHover(
        this.grid.queryPoint(
          event.offsetX,
          event.offsetY,
          this.camera,
          this.viewport,
          (run) => this.dotRadius(run.r),
          (run) => run.fade.alpha >= 0.5,
        ),
      )
    })
    on('pointerleave', () => {
      if (this.drag === null) this.setHover(null)
    })
    on('dblclick', (event) => {
      const { s, ox, oy } = projection(this.camera, this.viewport)
      const wx = (event.offsetX - ox) / s
      const wy = (event.offsetY - oy) / s
      const hit = this.data.projects.find((p) => Math.hypot(p.cx - wx, p.cy - wy) < p.r * 1.2)
      if (hit !== undefined) this.snap(hit)
    })

    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [role="dialog"]') !== null)) return
      if (event.key === 'f' || event.key === 'F') {
        const project = this.nearestProject()
        if (project !== null) this.snap(project)
      } else if (event.key === 'Escape') {
        this.fitAll()
      }
    }
    window.addEventListener('keydown', onKey)
    this.cleanups.push(() => {
      window.removeEventListener('keydown', onKey)
    })
  }
}
