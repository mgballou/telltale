// `TimeStrip`'s canvas: real runs per local day as columns of 1.4 px dots stacked by model
// family, five date ticks, and the brush frame. The days, counts and families come from
// `getIndexView`'s `dailyStrip`.
//
// Everything a drag moves lives on this object, outside React. A drag
// redraws only the strip; the Index hears once, on release (`onCommit`), and asks `getIndexView`
// then, so the galaxy does not refetch on every pointer move. Until the new reply lands, the strip
// keeps drawing the brush the person left.
//
// The handles are DOM elements (`role="slider"`, focusable) that React renders and this scene
// places. What the strip drew goes to `onState` as counts; each new view's first frame sets a
// `runs:strip-frame` mark.

import { ArcBuckets, CanvasSurface } from '../canvas'
import { readPalette } from '../galaxy/galaxy-scene'
import type { GalaxyPalette } from '../galaxy/galaxy-scene'
import type { IndexView, TimeRangeKey } from '../reader/api'
import { ALL_TOKENS } from '../tokens/tokens'
import { modelSwatchOf } from '../tokens/model-swatch'
import {
  DOT_RADIUS_PX,
  DOT_STEP_PX,
  columnAt,
  columnDots,
  columnX,
  dayText,
  edgeAt,
  edgeX,
  familyOrder,
  geometryOf,
  runsPerDot,
  spanOfBrush,
  spansYears,
  tickIndices,
} from './strip-layout'
import type { DaySpan, StripGeometry } from './strip-layout'

/** Columns outside the brush draw at this alpha (a sixth step: 2/6). */
export const OUTSIDE_ALPHA = 0.34
const FRAME_FILL = 'rgba(255, 255, 255, 0.04)'
const HANDLE_WIDTH_PX = 6
const HANDLE_HEIGHT_PX = 24
const TICK_PX = 4
const CLICK_SLOP_PX = 3

export interface StripPalette extends GalaxyPalette {
  readonly fgDim: string
  readonly fgMuted: string
}

export function readStripPalette(root: Element | null): StripPalette {
  const style = root === null || typeof getComputedStyle !== 'function' ? null : getComputedStyle(root)
  const read = (name: string): string => {
    const value = style?.getPropertyValue(name).trim() ?? ''
    return value === '' ? (ALL_TOKENS.find((t) => t.name === name)?.value ?? '#7A8190') : value
  }
  return { ...readPalette(root), fgDim: read('--rx-fg-dim'), fgMuted: read('--rx-fg-muted') }
}

/** What a view is for, beside the view: the check matches a strip to a `getIndexView` call by these. */
export interface StripMeta {
  readonly range: TimeRangeKey
  readonly indexVersion: number
  /** The request's `asOf`, epoch ms. */
  readonly asOf: number
}

export interface StripColumn {
  /** The local day's start, epoch ms. */
  readonly date: number
  readonly total: number
  readonly visible: number
  /** Dots drawn: `ceil(total / per)`. */
  readonly dots: number
}

/** What the strip drew in its last frame, for `data-state` and the check. Counts, indices and times only. */
export interface TimeStripState {
  readonly width: number
  readonly height: number
  readonly range: string | null
  readonly indexVersion: number
  readonly asOf: number
  readonly days: number
  readonly per: number
  readonly maxCount: number
  readonly columns: readonly StripColumn[]
  /** The brush drawn: a drag's while it runs, else the reply's. Null is the whole window. */
  readonly brush: DaySpan | null
  /** The brush the last reply carried, as columns and as the reply's instants. */
  readonly committed: DaySpan | null
  readonly brushRange: { readonly start: number; readonly end: number } | null
  /** Where the columns are, in CSS px of the canvas, so a check can read them from a screenshot. */
  readonly geometry: { readonly plotLeft: number; readonly cellWidth: number; readonly frameTop: number; readonly frameBottom: number; readonly dotBase: number; readonly dotStep: number }
  readonly dragging: boolean
  /** Columns drawn dim, outside the brush. */
  readonly dimmed: number
  readonly ticks: number
  /** Search matches are on show: days without one are gray. */
  readonly searchActive: boolean
  /** Days ringed white for holding a match, and the matches they hold. */
  readonly searchDays: number
  readonly searchRuns: number
  readonly frames: number
}

/** The search palette's matches per local day (day start, epoch ms, to count), numbered by the call that found them. */
export interface StripSearch {
  readonly seq: number
  readonly byDay: ReadonlyMap<number, number>
}

export interface StripSceneOptions {
  readonly palette: StripPalette
  readonly timeZone: string
  readonly handles: { readonly start: HTMLElement; readonly end: HTMLElement }
  /** The person let go of a brush, or nudged a handle: ask for this span (null: the whole window). */
  readonly onCommit: (span: DaySpan | null) => void
  /** The pointer moved onto another column, or off them: `x` is the column's center in the strip box. */
  readonly onHover?: (column: number | null, x: number) => void
  readonly onState?: (state: TimeStripState) => void
}

type Drag =
  | { readonly kind: 'start' | 'end'; readonly x: number; moved: boolean }
  | { readonly kind: 'move'; readonly x: number; readonly anchor: number; readonly from: DaySpan; moved: boolean }
  | { readonly kind: 'create'; readonly x: number; readonly anchor: number; moved: boolean }

const same = (a: DaySpan | null, b: DaySpan | null): boolean => (a === null ? b === null : b !== null && a.first === b.first && a.last === b.last)

export class StripScene {
  private readonly options: StripSceneOptions
  private readonly box: HTMLElement
  private readonly surface: CanvasSurface
  private readonly buckets = new ArcBuckets()
  private readonly cleanups: (() => void)[] = []
  private view: IndexView | null = null
  private meta: StripMeta | null = null
  private committed: DaySpan | null = null
  /** A span sent with `onCommit` whose reply has not come yet. */
  private pending: { readonly span: DaySpan | null } | null = null
  private draft: DaySpan | null = null
  private drag: Drag | null = null
  private hover: number | null = null
  private geometry: StripGeometry = geometryOf(0, 0, 0)
  private markPending = false
  private frames = 0
  private drawn: Omit<TimeStripState, 'width' | 'height' | 'range' | 'indexVersion' | 'asOf' | 'committed' | 'brushRange' | 'geometry' | 'dragging' | 'frames' | 'searchActive'> = {
    days: 0,
    per: 1,
    maxCount: 0,
    columns: [],
    brush: null,
    dimmed: 0,
    ticks: 0,
    searchDays: 0,
    searchRuns: 0,
  }
  private search: StripSearch | null = null
  private searchMarkPending = false

  /** `box` holds the canvas and the two handles; pointer input is read on it. */
  constructor(box: HTMLElement, canvas: HTMLCanvasElement, options: StripSceneOptions) {
    this.box = box
    this.options = options
    this.listen()
    this.surface = new CanvasSurface(canvas, {
      onResize: () => {
        queueMicrotask(() => {
          this.publish()
        })
      },
      onFrame: (ctx, _nowMs, width, height) => this.frame(ctx, width, height),
    })
  }

  destroy(): void {
    for (const cleanup of this.cleanups) cleanup()
    this.surface.destroy()
  }

  /** Shows a new reply; its brush replaces any drawn while the reply was on its way. */
  setView(view: IndexView | null, meta: StripMeta | null): void {
    this.view = view
    this.meta = meta
    this.committed = spanOfBrush(view?.dailyStrip ?? [], view?.brushRange ?? null)
    this.pending = null
    if (this.drag === null) this.draft = null
    this.markPending = true
    this.surface.wake()
  }

  /** Shows the search palette's matches: days without one turn gray, days with one keep their colors and get a white ring. Null restores them. */
  setSearch(search: StripSearch | null): void {
    if (search === this.search) return
    this.search = search
    this.searchMarkPending = true
    this.surface.wake()
  }

  /** The reader failed the last ask: draw the reply's brush again, not the one sent. */
  cancelPending(): void {
    if (this.pending === null) return
    this.pending = null
    this.surface.wake()
  }

  /** The brush as drawn now: a drag's, a sent one still on its way, or the reply's. */
  span(): DaySpan | null {
    if (this.draft !== null) return this.draft
    if (this.pending !== null) return this.pending.span
    return this.committed
  }

  /** Asks for `span` (keyboard, or a drag's end). A span over every day is no brush. */
  commit(span: DaySpan | null): void {
    const days = this.days()
    const next = span === null || (span.first <= 0 && span.last >= days - 1) ? null : span
    this.draft = null
    if (same(next, this.span())) {
      this.surface.wake()
      return
    }
    this.pending = { span: next }
    this.surface.wake()
    this.options.onCommit(next)
  }

  state(): TimeStripState {
    const size = this.surface.size
    const g = this.geometry
    const brush = this.view?.brushRange ?? null
    return {
      ...this.drawn,
      brushRange: brush === null ? null : { start: Number(brush.start), end: Number(brush.end) },
      geometry: { plotLeft: g.plotLeft, cellWidth: g.cellWidth, frameTop: g.frameTop, frameBottom: g.frameBottom, dotBase: g.dotBase, dotStep: DOT_STEP_PX },
      width: size.width,
      height: size.height,
      range: this.meta?.range ?? null,
      indexVersion: this.meta?.indexVersion ?? 0,
      asOf: this.meta?.asOf ?? 0,
      committed: this.committed,
      searchActive: this.search !== null,
      dragging: this.drag?.moved === true,
      frames: this.frames,
    }
  }

  private days(): number {
    return this.view?.dailyStrip.length ?? 0
  }

  private publish(): void {
    this.options.onState?.(this.state())
  }

  private frame(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
    this.frames += 1
    this.geometry = geometryOf(width, height, this.days())
    this.draw(ctx)
    this.placeHandles()
    if (this.markPending && this.meta !== null && this.view !== null) {
      this.markPending = false
      performance.mark('runs:strip-frame', {
        detail: { range: this.meta.range, indexVersion: this.meta.indexVersion, days: this.drawn.days, per: this.drawn.per, brush: this.committed, width, height },
      })
    }
    if (this.searchMarkPending) {
      this.searchMarkPending = false
      performance.mark('runs:strip-search-frame', {
        detail: { seq: this.search?.seq ?? null, active: this.search !== null, expectedDays: this.search?.byDay.size ?? 0, days: this.drawn.searchDays, runs: this.drawn.searchRuns },
      })
    }
    queueMicrotask(() => {
      this.publish()
    })
    return false
  }

  private draw(ctx: CanvasRenderingContext2D): void {
    const p = this.options.palette
    const g = this.geometry
    const days = this.view?.dailyStrip ?? []
    ctx.clearRect(0, 0, g.width, g.height)
    ctx.font = `11px ${p.fontMono}`

    if (this.view === null || days.length === 0) {
      // Loading: a flat baseline.
      this.baseline(ctx)
      this.drawn = { days: 0, per: 1, maxCount: 0, columns: [], brush: null, dimmed: 0, ticks: 0, searchDays: 0, searchRuns: 0 }
      return
    }

    const span = this.span()
    const first = span?.first ?? 0
    const last = span?.last ?? days.length - 1

    // The brush frame: the whole window when there is no brush.
    const x0 = Math.round(edgeX(g, first)) + 0.5
    const x1 = Math.round(edgeX(g, last + 1)) - 0.5
    ctx.beginPath()
    ctx.roundRect(x0, g.frameTop + 0.5, Math.max(1, x1 - x0), g.frameBottom - g.frameTop, 4)
    ctx.fillStyle = FRAME_FILL
    ctx.fill()
    ctx.strokeStyle = p.fgDim
    ctx.lineWidth = 1
    ctx.stroke()

    // Columns: linear counts, `per` runs a dot, families in one order from the bottom up.
    let maxCount = 0
    for (const d of days) maxCount = Math.max(maxCount, d.totalRuns)
    const per = runsPerDot(maxCount)
    const order = familyOrder(days)
    const columns: StripColumn[] = []
    let dimmed = 0
    const search = this.search
    const ringed: { x: number; top: number }[] = []
    let searchRuns = 0
    this.buckets.clear()
    for (const [i, d] of days.entries()) {
      const dots = columnDots(d, per, order)
      const inside = i >= first && i <= last
      if (!inside) dimmed += 1
      const alpha = inside ? 1 : OUTSIDE_ALPHA
      const x = columnX(g, i)
      const matches = search?.byDay.get(Number(d.date)) ?? 0
      // Under a search, a day without a match is all gray.
      const gray = search !== null && matches === 0
      for (const [j, family] of dots.entries()) {
        // A run a source or filter hides is gray; no fade between the two yet.
        const color = family === null || gray ? p.dimDot : p.swatches[modelSwatchOf(family)]
        this.buckets.add(color, alpha, x, g.dotBase - j * DOT_STEP_PX, DOT_RADIUS_PX)
      }
      if (matches > 0 && dots.length > 0) {
        ringed.push({ x, top: g.dotBase - (dots.length - 1) * DOT_STEP_PX })
        searchRuns += matches
      }
      columns.push({ date: Number(d.date), total: d.totalRuns, visible: d.visibleRuns, dots: dots.length })
    }
    this.buckets.fill(ctx)

    // A white ring around each day that holds a match: the column's dots, 2 px clear of them.
    if (ringed.length > 0) {
      const pad = DOT_RADIUS_PX + 2
      ctx.strokeStyle = p.focus
      ctx.lineWidth = 1
      ctx.beginPath()
      for (const c of ringed) {
        const w = Math.max(2, Math.round(pad * 2))
        const left = Math.round(c.x - w / 2) + 0.5
        const top = Math.round(c.top - pad) + 0.5
        ctx.roundRect(left, top, w, Math.round(g.dotBase + pad - (c.top - pad)), w / 2)
      }
      ctx.stroke()
    }

    if (maxCount === 0) {
      // Empty: the baseline and "0 runs".
      this.baseline(ctx)
      ctx.fillStyle = p.fgDim
      const text = '0 runs'
      ctx.fillText(text, (g.plotLeft + g.plotRight) / 2 - ctx.measureText(text).width / 2, (g.frameTop + g.frameBottom) / 2 + 4)
    }

    // Date ticks under the frame.
    const ticks = tickIndices(days.length)
    const withYear = spansYears(days, this.options.timeZone)
    ctx.strokeStyle = p.fgMuted
    ctx.beginPath()
    for (const i of ticks) {
      const x = Math.round(columnX(g, i)) + 0.5
      ctx.moveTo(x, g.frameBottom + 1)
      ctx.lineTo(x, g.frameBottom + 1 + TICK_PX)
    }
    ctx.stroke()
    ctx.fillStyle = p.fgDim
    for (const i of ticks) {
      const d = days[i]
      if (d === undefined) continue
      const text = dayText(this.options.timeZone, d.date, withYear)
      const w = ctx.measureText(text).width
      const x = Math.min(g.width - w - 2, Math.max(2, columnX(g, i) - w / 2))
      ctx.fillText(text, x, g.labelBaseline)
    }

    this.drawn = { days: days.length, per, maxCount, columns, brush: span, dimmed, ticks: ticks.length, searchDays: ringed.length, searchRuns }
  }

  private baseline(ctx: CanvasRenderingContext2D): void {
    const g = this.geometry
    ctx.strokeStyle = this.options.palette.borderStrong
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(g.plotLeft, Math.round(g.dotBase + 3) + 0.5)
    ctx.lineTo(g.plotRight, Math.round(g.dotBase + 3) + 0.5)
    ctx.stroke()
  }

  /** The handles sit on the brush frame's two ends; with no days they hide. */
  private placeHandles(): void {
    const { start, end } = this.options.handles
    const g = this.geometry
    const days = this.days()
    const hidden = days === 0
    const span = this.span()
    const top = `${String(Math.round((g.frameTop + g.frameBottom) / 2 - HANDLE_HEIGHT_PX / 2))}px`
    for (const [el, edge] of [
      [start, span?.first ?? 0],
      [end, (span?.last ?? days - 1) + 1],
    ] as const) {
      el.style.visibility = hidden ? 'hidden' : 'visible'
      el.style.left = `${String(Math.round(edgeX(g, edge) - HANDLE_WIDTH_PX / 2))}px`
      el.style.top = top
    }
  }

  private xOf(event: PointerEvent): number {
    return event.clientX - this.box.getBoundingClientRect().left
  }

  private listen(): void {
    const box = this.box
    const on = <K extends keyof HTMLElementEventMap>(type: K, handler: (event: HTMLElementEventMap[K]) => void) => {
      box.addEventListener(type, handler)
      this.cleanups.push(() => {
        box.removeEventListener(type, handler)
      })
    }
    const { start, end } = this.options.handles

    on('pointerdown', (event) => {
      if (event.button !== 0 || this.days() === 0) return
      const x = this.xOf(event)
      const g = this.geometry
      const n = this.days()
      if (event.target === start || event.target === end) {
        this.drag = { kind: event.target === start ? 'start' : 'end', x, moved: false }
      } else {
        const col = columnAt(g, x, n)
        const span = this.span()
        this.drag = span !== null && col >= span.first && col <= span.last ? { kind: 'move', x, anchor: col, from: span, moved: false } : { kind: 'create', x, anchor: col, moved: false }
      }
      box.setPointerCapture(event.pointerId)
      this.setHover(null)
    })

    on('pointermove', (event) => {
      const x = this.xOf(event)
      const drag = this.drag
      if (drag === null) {
        this.hoverAt(x, event.clientY - box.getBoundingClientRect().top, event.target)
        return
      }
      if (!drag.moved && Math.abs(x - drag.x) < CLICK_SLOP_PX) return
      drag.moved = true
      const g = this.geometry
      const n = this.days()
      const now = this.span() ?? { first: 0, last: n - 1 }
      switch (drag.kind) {
        case 'start':
          this.draft = { first: Math.min(edgeAt(g, x, n), now.last), last: now.last }
          break
        case 'end':
          this.draft = { first: now.first, last: Math.max(edgeAt(g, x, n) - 1, now.first) }
          break
        case 'move': {
          const width = drag.from.last - drag.from.first
          const first = Math.min(n - 1 - width, Math.max(0, drag.from.first + columnAt(g, x, n) - drag.anchor))
          this.draft = { first, last: first + width }
          break
        }
        case 'create': {
          const col = columnAt(g, x, n)
          this.draft = { first: Math.min(drag.anchor, col), last: Math.max(drag.anchor, col) }
          break
        }
      }
      this.surface.wake()
    })

    const release = (event: PointerEvent, keep: boolean): void => {
      const drag = this.drag
      this.drag = null
      if (box.hasPointerCapture(event.pointerId)) box.releasePointerCapture(event.pointerId)
      if (drag === null) return
      const draft = this.draft
      this.draft = null
      if (keep && drag.moved && draft !== null) this.commit(draft)
      else this.surface.wake()
    }
    on('pointerup', (event) => {
      release(event, true)
    })
    on('pointercancel', (event) => {
      release(event, false)
    })
    on('pointerleave', () => {
      if (this.drag === null) this.setHover(null)
    })
  }

  private hoverAt(x: number, y: number, target: EventTarget | null): void {
    const g = this.geometry
    const n = this.days()
    const { start, end } = this.options.handles
    const over = n > 0 && target !== start && target !== end && x >= g.plotLeft && x <= g.plotRight && y >= g.frameTop && y <= g.frameBottom
    const col = over ? columnAt(g, x, n) : null
    const span = this.span()
    this.box.style.cursor = !over ? '' : span !== null && col !== null && col >= span.first && col <= span.last ? 'grab' : 'crosshair'
    this.setHover(col)
  }

  private setHover(col: number | null): void {
    if (col === this.hover) return
    this.hover = col
    this.options.onHover?.(col, col === null ? 0 : columnX(this.geometry, col))
  }
}
