// `River` on RendererCore: the main stream of one run, its waits and its squeezed idle.
//
// Everything that changes per frame lives outside React: the hovered step on this object; the
// view span (the camera), the selection and the playhead on the page's `RecordController`, which
// the controls, the table and the detail read too. React hears when the hovered step changes, and
// the river's counts go to `onState` after each frame. The first frame that draws a run's whole
// main stream sets a `runs:river-frame` mark with what it drew, so a check reads the drawing
// without a test hook.
//
// Scroll zooms about the pointer's place on the axis, dragging pans, Left and Right move the
// selection one step and bring it into view, Space plays and pauses, and a click selects the dot
// or the wait under the pointer.
// What is drawn where comes from ./model.ts; this file paints it.

import type { ToolCategory } from 'agent-logs'

import { ArcBuckets, CanvasSurface } from '../canvas'
import { clockText } from '../record/clock'
import { momentOf } from '../record/controller'
import type { RecordChange, RecordController } from '../record/controller'
import { ALL_TOKENS } from '../tokens/tokens'
import { BREAK_PX, panned, uOf, uOfX, zoomed } from './axis'
import type { ViewSpan } from './axis'
import { dotAt, glyphAt, LEGEND_BAND_PX, riverFrame, riverLayout, viewShowing, waitAt } from './model'
import type { DotMark, RiverData, RiverFrame, RiverLayout, RiverStep } from './model'

/** The main stream's line: solid gray, and faint while the main agent waits on a sub-agent. */
export const STREAM_COLOR = '#6B7280'
export const STREAM_FAINT_COLOR = 'rgba(107, 114, 128, 0.28)'
/** Every stem and elbow of a lane; magenta marks only the spawn dot. */
export const STEM_COLOR = '#4B5260'
/** A lane stacked past the eighth. */
const STACKED_ALPHA = 0.35
const SPAWN_RADIUS_PX = 4
const STREAM_WIDTH_PX = 1.2
/** A wait's dashes are heavier than the stream, so a short one still shows. */
const WAIT_WIDTH_PX = 2
/** A wait's dashes. */
export const WAIT_DASH: readonly [number, number] = [5, 4]
/** The ring on a hovered or selected dot: 1.5 px, 3 px out from the dot. */
const RING_WIDTH_PX = 1.5
const RING_GAP_PX = 3
/** A break's zigzag: four strokes, 3 px either side of the line, 3 px in from each end. */
const ZIG_HALF_PX = 3
const ZIG_INSET_PX = 3
const ZIG_STROKES = 4
const TICK_PX = 5
const TICK_TEXT_PX = 17
/** A failure's cross: its middle this far above the axis, and this far each way. */
const CROSS_RISE_PX = 7
const CROSS_HALF_PX = 3
/** Failures at one place stack their crosses this far apart, up to the most. */
const CROSS_STEP_PX = 7
const CROSSES_MOST = 5
/** A limit stop's upright: short dashes, unlike a wait's. */
const LIMIT_DASH: readonly [number, number] = [2, 3]
/** A press that moves less than this is a click, not a drag. */
const CLICK_SLOP_PX = 3
/** How fast the wheel zooms: a factor of e per this many wheel units. */
const WHEEL_UNITS_PER_E = 1 / 0.0018
/** A wheel line is conventionally one line of text; pages use the river's full canvas height. */
const WHEEL_LINE_PX = 16
const RIVER_FRAME_MARK = 'runs:river-frame'
/** The box around a selected wait: this far above and below the stream. */
const WAIT_BOX_HALF_PX = 7
/** The deepest zoom: this share of the axis across the plot. */
export const MIN_SPAN = 1e-4
const FULL_TURN = Math.PI * 2

export interface RiverPalette {
  readonly fg: string
  readonly field: string
  readonly tools: Readonly<Record<ToolCategory, string>>
  readonly wait: string
  readonly bad: string
  readonly dim: string
  readonly axis: string
  readonly ring: string
  readonly fontMono: string
}

function fallback(name: string): string {
  return ALL_TOKENS.find((t) => t.name === name)?.value ?? '#9CA3AF'
}

/** Reads the tool colors and the rest once, at mount: Canvas needs color strings, not `var(...)`. */
export function readRiverPalette(root: Element | null): RiverPalette {
  const style = root === null || typeof getComputedStyle !== 'function' ? null : getComputedStyle(root)
  const read = (name: string): string => {
    const value = style?.getPropertyValue(name).trim() ?? ''
    return value === '' ? fallback(name) : value
  }
  return {
    fg: read('--rx-fg'),
    field: read('--rx-bg-field'),
    tools: {
      Read: read('--rx-tool-read'),
      Command: read('--rx-tool-command'),
      Edit: read('--rx-tool-edit'),
      Web: read('--rx-tool-web'),
      Agent: read('--rx-tool-agent'),
      Other: read('--rx-tool-other'),
    },
    wait: read('--rx-wait'),
    bad: read('--rx-bad'),
    dim: read('--rx-fg-dim'),
    axis: read('--rx-border-strong'),
    ring: read('--rx-focus-ring'),
    fontMono: read('--rx-font-mono'),
  }
}

/** What the river drew in its last frame, for `data-state` and the check. Counts and ids only. */
export interface RiverState {
  readonly runId: string | null
  readonly width: number
  readonly height: number
  /** Main-stream steps the river holds, and whether it holds them all. */
  readonly steps: number
  readonly complete: boolean
  readonly dots: number
  readonly waits: number
  /** Waits drawn as dashed gaps, and waits squeezed inside a break. */
  readonly waitGaps: number
  readonly waitsInBreaks: number
  readonly idleGaps: number
  readonly breaks: number
  /** Each break in view: where the stream and the axis stop and start again. */
  readonly breakXs: readonly { readonly stream: readonly [number, number]; readonly axis: readonly [number, number] }[]
  readonly labels: number
  readonly ticks: number
  /** Lanes drawn above and below the stream. */
  readonly lanesAbove: number
  readonly lanesBelow: number
  /** Magenta dots on the main stream: spawn steps, and starts with no spawn step. */
  readonly spawnDots: number
  readonly faintStretches: number
  readonly view: ViewSpan
  readonly plot: { readonly left: number; readonly width: number; readonly y0: number; readonly axisY: number }
  readonly hovered: string | null
  /** White rings drawn on the hovered dot: 0 or 1. */
  readonly hoverRings: number
  readonly selected: string | null
  readonly selectedSequence: number | null
  /** The selected wait, drawn boxed. */
  readonly selectedWait: string | null
  /** The playhead's place on the axis and its x, once something has moved it. */
  readonly playheadU: number | null
  readonly playheadX: number | null
  readonly playing: boolean
  /** The hours drawn as one mark each, with each mark's place and count. */
  readonly glyphs: readonly { readonly x: number; readonly y: number; readonly count: number }[]
  /** Failures and limit stops in view, by mark. */
  readonly failures: readonly { readonly x: number; readonly count: number }[]
  readonly limitStops: readonly { readonly x: number; readonly count: number; readonly label: string | null }[]
  readonly pxPerSubAgent: number | null
  /** What the last frame's script took to lay out and paint, in ms. */
  readonly drawMs: number
  readonly frames: number
}

export interface RiverMeta {
  readonly runId: string
  /** True once the river holds the whole main stream. */
  readonly complete: boolean
  /** Rides along into the `runs:river-frame` mark: what the reply says the run holds. */
  readonly expected: Readonly<Record<string, unknown>>
}

type Anchor = { readonly x: number; readonly y: number } | null

export interface RiverSceneOptions {
  readonly palette: RiverPalette
  readonly controller: RecordController
  /** The hovered step changed; `anchor` is the dot's center in window coordinates. */
  readonly onHoverStep?: (step: RiverStep | null, anchor: Anchor) => void
  readonly onState?: (state: RiverState) => void
  /** A grouped run: the sub-agents whose lanes are drawn changed. */
  readonly onLanes?: (ids: readonly string[]) => void
  /** The zone the axis's clock times are written in; the system's when not given. */
  readonly timeZone?: string
}

const round = (n: number, places: number): number => {
  const k = 10 ** places
  return Math.round(n * k) / k
}

export class RiverScene {
  private readonly options: RiverSceneOptions
  private readonly canvas: HTMLCanvasElement
  private readonly surface: CanvasSurface
  private readonly buckets = new ArcBuckets()
  private readonly widths = new Map<string, number>()
  private ctx: CanvasRenderingContext2D | null = null
  private data: RiverData | null = null
  private meta: RiverMeta | null = null
  private layout: RiverLayout | null = null
  private frameModel: RiverFrame | null = null
  private hover: number | null = null
  /** The selected step's place in `data.steps`, when the river draws it. */
  private selected: number | null = null
  private indexById: ReadonlyMap<string, number> = new Map()
  private pointer: { readonly x: number; readonly y: number } | null = null
  private press: { readonly x: number; readonly view: ViewSpan; moved: boolean; readonly id: number } | null = null
  private markPending = false
  /** Where the playhead last was, however it got there: playing opens what it passes from here. */
  private lastPlayheadTime: number | null = null
  private lanesTold = ''
  private drawMs = 0
  private frames = 0
  private readonly cleanups: (() => void)[] = []

  constructor(canvas: HTMLCanvasElement, options: RiverSceneOptions) {
    this.canvas = canvas
    this.options = options
    // The surface first: it throws when the webview has no 2D context, and then no listener
    // has been added to leak. It may measure and draw inside its constructor.
    this.surface = new CanvasSurface(canvas, {
      onResize: (width) => {
        this.relayout(width)
      },
      onFrame: (ctx, _nowMs, width, height) => this.frame(ctx, width, height),
    })
    this.listen()
    this.cleanups.push(options.controller.subscribe((change) => { this.onChange(change); }))
  }

  private get view(): ViewSpan {
    return this.options.controller.view
  }

  destroy(): void {
    for (const cleanup of this.cleanups) cleanup()
    this.surface.destroy()
  }

  /** A new run, or more of the same run's steps. A new run goes back to the whole view. */
  setData(data: RiverData | null, meta: RiverMeta | null): void {
    const newRun = meta?.runId !== this.meta?.runId
    this.data = data
    this.meta = meta
    if (newRun) {
      this.lanesTold = ''
      this.lastPlayheadTime = null
      this.options.controller.reset()
      this.widths.clear()
      performance.clearMarks(RIVER_FRAME_MARK)
    }
    this.hover = null
    this.options.onHoverStep?.(null, null)
    this.indexById = new Map(data?.steps.map((s, i) => [s.id, i]))
    this.options.controller.setSteps(data?.steps ?? [])
    this.findSelected()
    this.relayout(this.surface.size.width)
    this.markPending = meta?.complete === true
    this.surface.wake()
  }

  state(): RiverState {
    const f = this.frameModel
    const d = this.data
    const size = this.surface.size
    const hovered = this.hover === null ? null : (d?.steps[this.hover] ?? null)
    const selected = this.selected === null ? null : (d?.steps[this.selected] ?? null)
    return {
      runId: this.meta?.runId ?? null,
      width: size.width,
      height: size.height,
      steps: d?.steps.length ?? 0,
      complete: this.meta?.complete ?? false,
      dots: f?.dots.length ?? 0,
      waits: d?.waits.length ?? 0,
      waitGaps: f?.waits.length ?? 0,
      waitsInBreaks: f?.waitsInBreaks.length ?? 0,
      idleGaps: d?.idleGaps.length ?? 0,
      breaks: f?.breaks.length ?? 0,
      breakXs: (f?.breaks ?? []).map((b) => ({ stream: [round(b.stream.x0, 2), round(b.stream.x1, 2)], axis: [round(b.axis.x0, 2), round(b.axis.x1, 2)] })),
      labels: f?.labels.length ?? 0,
      ticks: f?.ticks.length ?? 0,
      lanesAbove: f?.lanes.filter((l) => l.y < f.y0).length ?? 0,
      lanesBelow: f?.lanes.filter((l) => l.y > f.y0).length ?? 0,
      spawnDots: f === null ? 0 : this.spawnDots(f),
      faintStretches: f?.segments.filter((s) => s.kind === 'faint').length ?? 0,
      view: { startU: this.view.startU, endU: this.view.endU },
      plot: { left: f?.left ?? 0, width: f?.plotWidth ?? 0, y0: f?.y0 ?? 0, axisY: f?.axisY ?? 0 },
      hovered: hovered?.id ?? null,
      hoverRings: hovered !== null && f?.dots.some((m) => m.index === this.hover) === true ? 1 : 0,
      selected: selected?.id ?? null,
      selectedSequence: selected?.sequenceIndex ?? null,
      selectedWait: this.options.controller.selection?.kind === 'wait' ? this.options.controller.selection.id : null,
      playheadU: this.options.controller.playhead?.u ?? null,
      playheadX: f === null ? null : this.playheadX(f),
      playing: this.options.controller.playing,
      glyphs: (f?.glyphs ?? []).map((g) => ({ x: round(g.x, 2), y: round(g.y, 2), count: g.count })),
      failures: (f?.failures ?? []).map((m) => ({ x: round(m.x, 2), count: m.count })),
      limitStops: (f?.limitStops ?? []).map((m) => ({ x: round(m.x, 2), count: m.count, label: m.label?.text ?? null })),
      pxPerSubAgent: f?.pxPerSubAgent == null ? null : round(f.pxPerSubAgent, 3),
      drawMs: round(this.drawMs, 2),
      frames: this.frames,
    }
  }

  private spawnDots(f: RiverFrame): number {
    const steps = this.data?.steps ?? []
    return f.spawns.length + f.dots.filter((d) => d.y === f.y0 && steps[d.index]?.category === 'Agent').length
  }

  private relayout(width: number): void {
    this.layout = this.data === null || width <= 0 ? null : riverLayout(this.data, width)
    if (this.layout !== null) this.options.controller.setAxis(this.layout.axis, this.layout.data.mode)
  }

  private findSelected(): void {
    const selection = this.options.controller.selection
    this.selected = selection?.kind === 'step' ? (this.indexById.get(selection.id) ?? null) : null
  }

  /** Something else, or this scene, moved the selection, the playhead or the view. */
  private onChange(change: RecordChange): void {
    const { controller } = this.options
    if (change.what === 'playhead') {
      if (change.source === 'scrubber') this.openHoursAtPlayhead(null)
      else if (change.source === 'play') this.openHoursAtPlayhead(this.lastPlayheadTime)
      this.lastPlayheadTime = controller.playhead?.time ?? null
    }
    if (change.what === 'selection') {
      this.findSelected()
      this.openHourOfSelected()
    }
    if (change.what === 'view') {
      performance.clearMarks(RIVER_FRAME_MARK)
      if (change.source !== 'river') this.setHover(null)
    }
    // A selection made elsewhere, or by a key, comes into view; so does a playhead that plays on.
    const reveal =
      change.what === 'selection' && change.source !== 'river' && change.source !== 'scrubber' && change.source !== 'play'
        ? (controller.selection?.at ?? null)
        : change.what === 'playhead' && change.source !== 'river'
          ? (controller.playhead?.time ?? null)
          : null
    if (reveal !== null && this.layout !== null) this.setView(viewShowing(this.view, uOf(this.layout.axis, reveal)), change.source)
    this.surface.wake()
  }

  /**
   * A scrub into a folded sub-agent's span, or playing through one from `previousTime`, opens its
   * hour so the lane can be loaded. Hours overlap when a sub-agent outlasts its own, so every one
   * that matches opens.
   */
  private openHoursAtPlayhead(previousTime: number | null): void {
    const { controller } = this.options
    const at = controller.playhead?.time
    const data = this.data
    if (!controller.grouped || at === undefined || data?.groups === undefined) return
    const reached = new Set(
      data.subAgents?.filter((a) => at >= a.startedAt && (at <= a.endedAt || (previousTime !== null && previousTime <= a.endedAt))).map((a) => a.id),
    )
    for (const group of data.groups) if (group.subAgentIds.some((id) => reached.has(id))) controller.openHour(group.bucketStart)
  }

  /** A selected sub-agent step inside a grouped hour opens that hour, so it can be seen. */
  private openHourOfSelected(): void {
    const { controller } = this.options
    const selection = controller.selection
    if (!controller.grouped || selection?.kind !== 'step' || selection.agent === undefined) return
    const agent = selection.agent
    const group = this.data?.groups?.find((g) => g.subAgentIds.includes(agent))
    if (group !== undefined) controller.openHour(group.bucketStart)
  }

  private playheadX(f: RiverFrame): number | null {
    const at = this.options.controller.playhead
    if (at === null) return null
    const x = f.left + ((at.u - this.view.startU) / (this.view.endU - this.view.startU)) * f.plotWidth
    return x < f.left - 0.5 || x > f.left + f.plotWidth + 0.5 ? null : round(x, 2)
  }

  private readonly measure = (text: string): number => {
    let w = this.widths.get(text)
    if (w === undefined) {
      w = this.ctx?.measureText(text).width ?? text.length * 7
      this.widths.set(text, w)
    }
    return w
  }

  private frame(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
    this.frames += 1
    this.ctx = ctx
    ctx.font = `11px ${this.options.palette.fontMono}`
    ctx.clearRect(0, 0, width, height)
    const layout = this.layout
    if (layout === null) {
      this.frameModel = null
      queueMicrotask(this.publish)
      return false
    }
    const from = performance.now()
    const frame = riverFrame(layout, this.view, { width, height }, { measure: this.measure, fold: this.options.controller.fold, ...(this.options.timeZone === undefined ? {} : { timeZone: this.options.timeZone }) })
    this.frameModel = frame
    this.paint(ctx, frame)
    this.drawMs = performance.now() - from
    if (this.markPending && this.meta !== null) {
      this.markPending = false
      performance.mark(RIVER_FRAME_MARK, { detail: this.markDetail(layout, frame) })
    }
    queueMicrotask(this.publish)
    return false
  }

  private readonly publish = (): void => {
    this.options.onState?.(this.state())
    const f = this.frameModel
    if (f === null || this.data?.groups === undefined) return
    this.options.controller.setGrouped(f.glyphs.length > 0)
    const ids = f.lanes.map((l) => l.id)
    const told = ids.join(',')
    if (told === this.lanesTold) return
    this.lanesTold = told
    this.options.onLanes?.(ids)
  }

  /** What the frame drew, for the check: every dot's place, every gap and break, and the reply's own counts. */
  private markDetail(layout: RiverLayout, f: RiverFrame): Record<string, unknown> {
    return {
      ...this.meta?.expected,
      runId: this.meta?.runId ?? null,
      width: f.width,
      height: f.height,
      plot: { left: f.left, width: f.plotWidth, y0: f.y0, axisY: f.axisY },
      view: { ...this.view },
      steps: layout.data.steps.length,
      dots: f.dots.length,
      dotX: f.dots.map((d) => round(d.x, 2)),
      dotY: f.dots.map((d) => round(d.y, 2)),
      streamX: f.dots.filter((d) => d.y === f.y0).map((d) => round(d.x, 2)),
      dotR: f.dots.map((d) => round(d.r, 2)),
      dotU: Array.from(layout.stepU, (u) => round(u, 7)),
      dotSeq: layout.data.steps.map((s) => s.sequenceIndex),
      unmeasured: layout.data.steps.filter((s) => s.tokens === null).length,
      unmeasuredR: f.dots.filter((d) => layout.data.steps[d.index]?.tokens === null).map((d) => round(d.r, 2)),
      segments: f.segments.length,
      axisSegments: f.axisSegments.length,
      waits: layout.data.waits.length,
      waitGaps: f.waits.map((w) => ({ id: w.id, x0: round(w.x0, 2), x1: round(w.x1, 2) })),
      dashedSegments: f.segments.filter((s) => s.kind === 'wait').length,
      waitsInBreaks: f.waitsInBreaks,
      idleGaps: layout.data.idleGaps.length,
      breaks: f.breaks.map((b) => ({ id: b.id, wait: b.wait, stream: { x0: round(b.stream.x0, 2), x1: round(b.stream.x1, 2) }, axis: { x0: round(b.axis.x0, 2), x1: round(b.axis.x1, 2) } })),
      labels: f.labels.map((l) => ({ kind: l.kind, text: l.text, x: round(l.x, 1) })),
      ticks: f.ticks.length,
      streamDots: f.dots.filter((d) => d.y === f.y0).length,
      streamSteps: layout.data.steps.filter((s) => (s.agent ?? null) === null).length,
      subAgents: layout.data.subAgents?.length ?? 0,
      lanes: f.lanes.map((l) => ({ id: l.id, x0: round(l.x0, 2), x1: round(l.x1, 2), y: round(l.y, 2), faint: l.faint })),
      spawnDots: this.spawnDots(f),
      stemColor: STEM_COLOR,
      faintColor: STREAM_FAINT_COLOR,
      faint: f.segments.filter((s) => s.kind === 'faint').map((s) => ({ x0: round(s.x0, 2), x1: round(s.x1, 2) })),
      blocking: (layout.data.subAgents ?? []).filter((a) => a.blocking && a.parentId === null).map((a) => ({ x0: round(f.left + ((uOf(layout.axis, a.startedAt) - this.view.startU) / (this.view.endU - this.view.startU)) * f.plotWidth, 2), x1: round(f.left + ((uOf(layout.axis, a.endedAt) - this.view.startU) / (this.view.endU - this.view.startU)) * f.plotWidth, 2) })),
      middles: (layout.data.subAgents ?? []).map((a) => ({ id: a.id, blocking: a.blocking && a.parentId === null, x: round(f.left + (((uOf(layout.axis, a.startedAt) + uOf(layout.axis, a.endedAt)) / 2 - this.view.startU) / (this.view.endU - this.view.startU)) * f.plotWidth, 2) })),
      segmentKinds: f.segments.map((s) => ({ x0: round(s.x0, 2), x1: round(s.x1, 2), kind: s.kind })),
      laneNote: f.laneNote,
      laneLabels: f.laneLabels.length,
      groups: layout.data.groups?.length ?? 0,
      glyphs: f.glyphs.map((g) => ({ bucket: g.bucket, count: g.count, x: round(g.x, 2) })),
      pxPerSubAgent: f.pxPerSubAgent === null ? null : round(f.pxPerSubAgent, 3),
    }
  }

  private paint(ctx: CanvasRenderingContext2D, f: RiverFrame): void {
    const p = this.options.palette

    // The axis, broken at each idle break, with its clock times.
    ctx.lineWidth = 1
    ctx.strokeStyle = p.axis
    ctx.beginPath()
    for (const s of f.axisSegments) {
      ctx.moveTo(s.x0, f.axisY + 0.5)
      ctx.lineTo(s.x1, f.axisY + 0.5)
    }
    for (const t of f.ticks) {
      ctx.moveTo(Math.round(t.x) + 0.5, f.axisY)
      ctx.lineTo(Math.round(t.x) + 0.5, f.axisY + TICK_PX)
    }
    ctx.stroke()
    ctx.fillStyle = p.dim
    for (const t of f.ticks) ctx.fillText(t.label, t.labelX, f.axisY + TICK_TEXT_PX)

    // The main stream: solid, dashed in the wait color across each wait.
    ctx.lineWidth = STREAM_WIDTH_PX
    ctx.strokeStyle = STREAM_COLOR
    ctx.beginPath()
    for (const s of f.segments) {
      if (s.kind !== 'stream') continue
      ctx.moveTo(s.x0, f.y0)
      ctx.lineTo(s.x1, f.y0)
    }
    ctx.stroke()
    ctx.strokeStyle = STREAM_FAINT_COLOR
    ctx.beginPath()
    for (const s of f.segments) {
      if (s.kind !== 'faint') continue
      ctx.moveTo(s.x0, f.y0)
      ctx.lineTo(s.x1, f.y0)
    }
    ctx.stroke()
    ctx.strokeStyle = p.wait
    ctx.lineWidth = WAIT_WIDTH_PX
    ctx.setLineDash(WAIT_DASH)
    ctx.beginPath()
    for (const s of f.segments) {
      if (s.kind !== 'wait') continue
      ctx.moveTo(s.x0, f.y0)
      ctx.lineTo(s.x1, f.y0)
    }
    ctx.stroke()
    ctx.setLineDash([])

    // Each break: a zigzag across the gap on the stream and on the axis, nothing else inside.
    ctx.lineWidth = 1
    // A break that holds a wait is in the wait color on the stream; the axis stays gray.
    // A break whose middle is off the plot draws no mark.
    const marked = f.breaks.filter((b) => {
      const mid = (b.stream.x0 + b.stream.x1) / 2
      return mid >= f.left && mid <= f.left + f.plotWidth
    })
    for (const b of marked) {
      ctx.strokeStyle = b.wait ? p.wait : p.dim
      ctx.beginPath()
      zigzag(ctx, b.stream.x0, b.stream.x1, f.y0)
      ctx.stroke()
    }
    ctx.strokeStyle = p.dim
    ctx.beginPath()
    for (const b of marked) zigzag(ctx, b.axis.x0, b.axis.x1, f.axisY + 0.5)
    ctx.stroke()

    this.paintLanes(ctx, f)
    this.paintGlyphs(ctx, f)

    // Dots, one path and one fill per color. A spawn inside a lane is gray: magenta is the stream's.
    const steps = this.data?.steps ?? []
    this.buckets.clear()
    for (const d of f.dots) {
      const s = steps[d.index]
      if (s === undefined) continue
      this.buckets.add(s.category === 'Agent' && (s.agent ?? null) !== null ? p.tools.Other : p.tools[s.category], 1, d.x, d.y, d.r)
    }
    for (const s of f.spawns) this.buckets.add(p.tools.Agent, 1, s.x, s.y, SPAWN_RADIUS_PX)
    this.buckets.fill(ctx)

    this.paintSelectedWait(ctx, f)

    // One white ring on the hovered dot, and one on the selected dot.
    ctx.strokeStyle = p.ring
    ctx.lineWidth = RING_WIDTH_PX
    for (const i of new Set([this.hover, this.selected])) {
      if (i === null) continue
      const d = this.dotOf(f, i)
      if (d === null) continue
      ctx.beginPath()
      ctx.arc(d.x, d.y, d.r + RING_GAP_PX, 0, FULL_TURN)
      ctx.stroke()
    }

    for (const l of f.labels) {
      // A backing in the field's color keeps a label legible where a lane crosses it.
      ctx.fillStyle = p.field
      ctx.fillRect(l.x - 2, l.y - 10, this.measure(l.text) + 4, 13)
      ctx.fillStyle = l.kind === 'wait' ? p.wait : p.dim
      ctx.fillText(l.text, l.x, l.y)
    }
    ctx.fillStyle = p.fg
    for (const l of f.laneLabels) ctx.fillText(l.text, l.x, l.y)
    if (f.laneNote !== null) {
      ctx.fillStyle = p.dim
      ctx.fillText(f.laneNote, f.left, f.axisY - (f.failures.length === 0 ? 6 : CROSS_RISE_PX + CROSS_HALF_PX + (CROSSES_MOST - 1) * CROSS_STEP_PX + 4))
    }
    this.paintLimitStops(ctx, f)
    this.paintPlayhead(ctx, f)
    // Last, so a line at the same time never runs through a cross.
    this.paintFailures(ctx, f)
  }

  /** A cross for each failure, stacked where they crowd, so a cluster shows by its height. The count says how many past the most. */
  private paintFailures(ctx: CanvasRenderingContext2D, f: RiverFrame): void {
    if (f.failures.length === 0) return
    const y = f.axisY - CROSS_RISE_PX
    const reach = CROSS_HALF_PX + 2
    ctx.fillStyle = this.options.palette.field
    for (const m of f.failures) {
      const up = (Math.min(m.count, CROSSES_MOST) - 1) * CROSS_STEP_PX
      ctx.fillRect(m.x - reach, y - up - reach, 2 * reach, up + 2 * reach)
    }
    ctx.strokeStyle = this.options.palette.bad
    ctx.lineWidth = RING_WIDTH_PX
    ctx.beginPath()
    for (const m of f.failures) {
      for (let i = 0; i < Math.min(m.count, CROSSES_MOST); i += 1) {
        const cy = y - i * CROSS_STEP_PX
        ctx.moveTo(m.x - CROSS_HALF_PX, cy - CROSS_HALF_PX)
        ctx.lineTo(m.x + CROSS_HALF_PX, cy + CROSS_HALF_PX)
        ctx.moveTo(m.x + CROSS_HALF_PX, cy - CROSS_HALF_PX)
        ctx.lineTo(m.x - CROSS_HALF_PX, cy + CROSS_HALF_PX)
      }
    }
    ctx.stroke()
    ctx.fillStyle = this.options.palette.fg
    for (const m of f.failures) if (m.labelX !== null) ctx.fillText(String(m.count), m.labelX, y + 4)
  }

  private paintLimitStops(ctx: CanvasRenderingContext2D, f: RiverFrame): void {
    if (f.limitStops.length === 0) return
    const p = this.options.palette
    ctx.strokeStyle = p.fg
    ctx.lineWidth = 1
    ctx.setLineDash(LIMIT_DASH)
    ctx.beginPath()
    for (const m of f.limitStops) {
      ctx.moveTo(Math.round(m.x) + 0.5, LEGEND_BAND_PX + 8)
      ctx.lineTo(Math.round(m.x) + 0.5, f.axisY)
    }
    ctx.stroke()
    ctx.setLineDash([])
    for (const m of f.limitStops) {
      if (m.label === null) continue
      ctx.fillStyle = p.field
      ctx.fillRect(m.label.x - 2, m.label.y - 10, this.measure(m.label.text) + 4, 13)
      ctx.fillStyle = p.fg
      ctx.fillText(m.label.text, m.label.x, m.label.y)
    }
  }

  /** A thin box around the selected wait's gap, or around the break that holds it. */
  private paintSelectedWait(ctx: CanvasRenderingContext2D, f: RiverFrame): void {
    const selection = this.options.controller.selection
    if (selection?.kind !== 'wait') return
    const gap = f.waits.find((w) => w.id === selection.id) ?? (f.waitsInBreaks.includes(selection.id) ? this.breakOf(f, selection.at) : undefined)
    if (gap === undefined) return
    ctx.strokeStyle = this.options.palette.ring
    ctx.lineWidth = 1
    ctx.strokeRect(Math.round(gap.x0) - 0.5, f.y0 - WAIT_BOX_HALF_PX, Math.max(3, Math.round(gap.x1 - gap.x0)) + 1, WAIT_BOX_HALF_PX * 2)
  }

  private breakOf(f: RiverFrame, time: number): { x0: number; x1: number } | undefined {
    if (this.layout === null) return undefined
    const x = f.left + ((uOf(this.layout.axis, time) - this.view.startU) / (this.view.endU - this.view.startU)) * f.plotWidth
    return f.breaks.map((b) => b.stream).find((b) => x >= b.x0 - 0.5 && x <= b.x1 + 0.5)
  }

  private paintPlayhead(ctx: CanvasRenderingContext2D, f: RiverFrame): void {
    const x = this.playheadX(f)
    const at = this.options.controller.playhead
    if (x === null || at === null || this.data === null) return
    ctx.strokeStyle = this.options.palette.ring
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(Math.round(x) + 0.5, LEGEND_BAND_PX - 4)
    ctx.lineTo(Math.round(x) + 0.5, f.axisY)
    ctx.stroke()
    const wall = this.data.end - this.data.start
    const text = `${clockText(at.time - this.data.start, wall)} / ${clockText(wall, wall)}`
    const width = ctx.measureText(text).width
    ctx.fillStyle = this.options.palette.ring
    // Under the legend's row, so the two never meet.
    ctx.fillText(text, x + 5 + width > f.width - 2 ? x - 5 - width : x + 5, LEGEND_BAND_PX + 6)
  }

  /** Each lane: up from the stream (or its parent's lane), along, and back down. */
  private paintLanes(ctx: CanvasRenderingContext2D, f: RiverFrame): void {
    if (f.lanes.length === 0) return
    const left = f.left
    const right = f.left + f.plotWidth
    const inside = (x: number): number => Math.max(left, Math.min(right, x))
    ctx.lineWidth = 1
    ctx.strokeStyle = STEM_COLOR
    for (const faint of [false, true]) {
      ctx.globalAlpha = faint ? STACKED_ALPHA : 1
      ctx.beginPath()
      for (const l of f.lanes) {
        if (l.faint !== faint) continue
        if (l.x0 >= left) {
          ctx.moveTo(l.x0, l.fromY)
          ctx.lineTo(l.x0, l.y)
        }
        ctx.moveTo(inside(l.x0), l.y)
        ctx.lineTo(inside(l.x1), l.y)
        if (l.x1 <= right) ctx.lineTo(l.x1, l.fromY)
      }
      ctx.stroke()
    }
    ctx.globalAlpha = 1
  }

  /** One mark per grouped hour: a stem off the stream, a spawn dot, and the count. */
  private paintGlyphs(ctx: CanvasRenderingContext2D, f: RiverFrame): void {
    if (f.glyphs.length === 0) return
    const p = this.options.palette
    ctx.lineWidth = 1
    ctx.strokeStyle = STEM_COLOR
    ctx.beginPath()
    for (const g of f.glyphs) {
      ctx.moveTo(g.x, f.y0)
      ctx.lineTo(g.x, g.y)
    }
    ctx.stroke()
    this.buckets.clear()
    for (const g of f.glyphs) this.buckets.add(p.tools.Agent, 1, g.x, g.y, SPAWN_RADIUS_PX)
    this.buckets.fill(ctx)
    ctx.fillStyle = p.fg
    for (const g of f.glyphs) if (g.label !== null) ctx.fillText(String(g.count), g.label.x, g.label.y)
  }

  private dotOf(f: RiverFrame, index: number): DotMark | null {
    // Dots come in step order, less those off screen: a short search from the index down.
    for (let k = Math.min(index, f.dots.length - 1); k >= 0; k -= 1) {
      const d = f.dots[k]
      if (d === undefined) continue
      if (d.index === index) return d
      if (d.index < index) break
    }
    return null
  }

  private setView(view: ViewSpan, source: RecordChange['source'] = 'river'): void {
    this.options.controller.setView(view, source)
  }

  private localPoint(event: MouseEvent): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  private setHover(index: number | null): void {
    if (index === this.hover) return
    this.hover = index
    this.surface.wake()
    const f = this.frameModel
    const step = index === null ? null : (this.data?.steps[index] ?? null)
    const d = index === null || f === null ? null : this.dotOf(f, index)
    if (step === null || d === null) {
      this.options.onHoverStep?.(null, null)
      return
    }
    const rect = this.canvas.getBoundingClientRect()
    this.options.onHoverStep?.(step, { x: rect.left + d.x, y: rect.top + d.y })
  }

  /** The dot under the pointer's last place, once the next frame has drawn. */
  private findHoverAgain(): void {
    const f = this.frameModel
    const at = this.pointer
    this.setHover(f === null || at === null || this.press?.moved === true ? null : (dotAt(f, at.x, at.y)?.index ?? null))
  }

  /** A click: the hour mark or dot under the pointer, else the wait whose gap it is on. */
  private click(f: RiverFrame, at: { readonly x: number; readonly y: number }): void {
    const hour = glyphAt(f, at.x, at.y)
    if (hour !== null) {
      this.options.controller.openHour(hour)
      return
    }
    const hit = dotAt(f, at.x, at.y)
    const step = hit === null ? undefined : this.data?.steps[hit.index]
    if (step !== undefined) {
      this.options.controller.select(momentOf(step), 'river')
      return
    }
    const id = waitAt(f, at.x, at.y)
    const wait = id === null ? undefined : this.data?.waits.find((w) => w.id === id)
    if (wait !== undefined) this.options.controller.select({ kind: 'wait', id: wait.id, at: wait.startedAt }, 'river')
  }

  private listen(): void {
    const canvas = this.canvas
    const on = <K extends keyof HTMLElementEventMap>(type: K, handler: (event: HTMLElementEventMap[K]) => void, options?: AddEventListenerOptions): void => {
      canvas.addEventListener(type, handler, options)
      this.cleanups.push(() => {
        canvas.removeEventListener(type, handler, options)
      })
    }

    on(
      'wheel',
      (event) => {
        const f = this.frameModel
        if (f === null) return
        event.preventDefault()
        const at = this.localPoint(event)
        const anchorU = uOfX(at.x - f.left, this.view, f.plotWidth)
        const scale = event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? WHEEL_LINE_PX
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? this.canvas.clientHeight || f.height
            : 1
        this.setView(zoomed(this.view, anchorU, Math.exp(-(event.deltaY * scale) / WHEEL_UNITS_PER_E), MIN_SPAN))
        this.setHover(null)
      },
      { passive: false },
    )

    on('pointerdown', (event) => {
      if (event.button !== 0) return
      const at = this.localPoint(event)
      this.press = { x: at.x, view: this.view, moved: false, id: event.pointerId }
      canvas.setPointerCapture(event.pointerId)
    })

    on('pointermove', (event) => {
      const at = this.localPoint(event)
      this.pointer = at
      const press = this.press
      const f = this.frameModel
      if (press !== null && f !== null) {
        const dx = at.x - press.x
        if (Math.abs(dx) > CLICK_SLOP_PX) press.moved = true
        if (press.moved) {
          this.setHover(null)
          this.setView(panned(press.view, (-dx / f.plotWidth) * (press.view.endU - press.view.startU)))
          return
        }
      }
      this.setHover(f === null ? null : (dotAt(f, at.x, at.y)?.index ?? null))
    })

    const release = (event: PointerEvent): void => {
      const press = this.press
      this.press = null
      if (press === null) return
      if (canvas.hasPointerCapture(press.id)) canvas.releasePointerCapture(press.id)
      if (!press.moved && event.type === 'pointerup') {
        const f = this.frameModel
        if (f !== null) this.click(f, this.localPoint(event))
      }
      queueMicrotask(() => {
        this.findHoverAgain()
      })
    }
    on('pointerup', release)
    on('pointercancel', release)

    on('pointerleave', () => {
      this.pointer = null
      if (this.press === null) this.setHover(null)
    })

    on('keydown', (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      if ((this.data?.steps.length ?? 0) === 0) return
      if (event.key === ' ') this.options.controller.toggle()
      else if (event.key === 'ArrowLeft') this.options.controller.stepBy(-1)
      else if (event.key === 'ArrowRight') this.options.controller.stepBy(1)
      else return
      event.preventDefault()
    })
  }
}

/**
 * The break's mark in the middle of x0 to x1 on the line at y: 26 px at most, flat for 3 px at
 * each end and a zigzag between. A break zoomed wider than that stays empty either side of it.
 */
function zigzag(ctx: CanvasRenderingContext2D, from: number, to: number, y: number): void {
  const half = Math.min(to - from, BREAK_PX) / 2
  const x0 = (from + to) / 2 - half
  const x1 = (from + to) / 2 + half
  const a = x0 + ZIG_INSET_PX
  const b = x1 - ZIG_INSET_PX
  ctx.moveTo(x0, y)
  if (b > a) {
    ctx.lineTo(a, y)
    for (let k = 1; k < ZIG_STROKES; k += 1) ctx.lineTo(a + ((b - a) * k) / ZIG_STROKES, y + (k % 2 === 1 ? -ZIG_HALF_PX : ZIG_HALF_PX))
    ctx.lineTo(b, y)
  }
  ctx.lineTo(x1, y)
}
