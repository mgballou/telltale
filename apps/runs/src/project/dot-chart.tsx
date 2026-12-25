// `DotChart`: one figure per day or week as columns of dots, stacked by model or source.
// Two canvases: the lower holds the axes and dots and redraws only for new data or a new size,
// the upper holds the crosshair, so moving it across three charts costs three lines.
//
// The caller owns the hovered bucket and hands it to every chart, which keeps them in step. The
// chart reports a hover only when the pointer reaches another bucket, and a pick on every click or
// arrow key. What it drew goes to `data-state` on its box, as JSON figures, not through React state.

import type { Instant } from 'agent-logs'
import { useEffect, useId, useRef } from 'react'
import type { KeyboardEvent, MouseEvent, PointerEvent } from 'react'

import { durationText } from '@/lib/time-format'
import { tokensShort } from '@/lib/usage-format'

import { ArcBuckets, CanvasSurface } from '../canvas'
import type { TrendBucket } from '../reader/api'
import { dayText, tickIndices } from '../strip/strip-layout'
import { readStripPalette } from '../strip/strip-scene'
import type { StripPalette } from '../strip/strip-scene'

export type DotChartMetric = 'runs' | 'tokens' | 'activeHours'

export interface TrendBucketPoint extends Omit<TrendBucket, 'breakdown'> {
  /** The chart's own figure per model family or source, from the bottom of the stack up. */
  readonly breakdown: readonly { readonly key: string; readonly color: string; readonly value: number }[]
}

export interface DotChartProps {
  readonly title: string
  readonly metric: DotChartMetric
  readonly granularity: 'day' | 'week'
  readonly buckets: readonly TrendBucketPoint[]
  readonly timeZone: string
  /** The crosshair's bucket, the same for every chart on show. */
  readonly hoveredBucketStart: Instant | null
  readonly loading?: boolean
  /** The pointer reached another bucket, or left the chart. */
  readonly onHoverBucket: (bucket: TrendBucketPoint | null) => void
  /** A click or a key chose this bucket. The chart has the focus by then. */
  readonly onPickBucket: (bucket: TrendBucketPoint) => void
}

/** Runs whose logs hold no token usage: the reader's 0 is then no figure, and is never shown as one. */
export const tokensUnmeasured = (b: Pick<TrendBucket, 'runCount' | 'tokensTotal' | 'costEstimate'>): boolean =>
  b.runCount > 0 && b.tokensTotal === 0 && b.costEstimate.kind === 'unmeasured'

/* --------------------------------------------------------------- scale -- */

/** The tallest column holds at most this many dots. */
export const DOTS_MAX = 15
/** An axis label every this many dots. */
const TICK_DOTS = 5
const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** Units whose fifth multiple is a round time, up to a day's worth; past these, round hours. */
const TIME_UNITS = [1, 2, 3, 6, 12, 24].map((m) => m * MINUTE)

/** What one dot stands for, so that `max` fits in `DOTS_MAX` dots. */
export function unitsPerDot(metric: DotChartMetric, max: number): number {
  const least = max / DOTS_MAX
  if (metric === 'activeHours') {
    const unit = TIME_UNITS.find((u) => u >= least)
    if (unit !== undefined) return unit
  }
  const base = metric === 'activeHours' ? HOUR : 1
  for (let power = base; ; power *= 10) {
    for (const step of [1, 2, 5]) if (power * step >= least) return power * step
  }
}

/** One color per dot, from the bottom up: dot `j` wears the color of the stack at `j * per`. */
export function dotColors(breakdown: TrendBucketPoint['breakdown'], per: number): string[] {
  const total = breakdown.reduce((n, s) => n + s.value, 0)
  const colors: string[] = []
  let k = 0
  let top = breakdown[0]?.value ?? 0
  for (let j = 0; j < Math.ceil(total / per); j += 1) {
    while (j * per >= top && k < breakdown.length - 1) {
      k += 1
      top += breakdown[k]?.value ?? 0
    }
    colors.push(breakdown[k]?.color ?? '')
  }
  return colors
}

function axisText(metric: DotChartMetric, value: number): string {
  if (value === 0) return '0'
  if (metric === 'runs') return value.toLocaleString('en-US')
  if (metric === 'tokens') return tokensShort(value).replace('.0', '')
  return value < HOUR ? `${String(value / MINUTE)}m` : `${String(value / HOUR)}h`
}

function perText(metric: DotChartMetric, per: number): string {
  if (metric === 'runs') return per === 1 ? '1 run' : `${axisText(metric, per)} runs`
  return metric === 'tokens' ? `${axisText(metric, per)} tok` : durationText(per)
}

/* --------------------------------------------------------------- scene -- */

const PLOT_LEFT_PX = 40
const PLOT_RIGHT_PX = 8
const PLOT_TOP_PX = 8
const DOT_STEP_PX = 7
const DOT_RADIUS_PX = 3
const PLOT_BOTTOM_PX = PLOT_TOP_PX + DOTS_MAX * DOT_STEP_PX
const CHART_HEIGHT_PX = PLOT_BOTTOM_PX + 21

interface ChartData {
  readonly metric: DotChartMetric
  readonly per: number
  readonly buckets: readonly TrendBucketPoint[]
  readonly timeZone: string
}

/** What a chart drew last, for `data-state` and the check. Figures and places only. */
export interface DotChartState {
  readonly per: number
  readonly columns: readonly { readonly start: number; readonly x: number; readonly value: number; readonly dots: number; readonly unmeasured: boolean }[]
  readonly colors: readonly string[]
  /** The top of the tallest column, and of the plot, in CSS px. */
  readonly highest: number
  readonly plotTop: number
  readonly crosshairX: number | null
  /** JS time of the last crosshair draw. */
  readonly crosshairMs: number
}

const columnX = (width: number, count: number, i: number): number =>
  PLOT_LEFT_PX + ((i + 0.5) * Math.max(0, width - PLOT_LEFT_PX - PLOT_RIGHT_PX)) / count

class DotChartScene {
  private readonly base: CanvasSurface
  private readonly overlay: CanvasSurface
  private readonly dots = new ArcBuckets()
  private readonly palette: StripPalette
  private data: ChartData | null = null
  private hover = -1
  private state: DotChartState = { per: 1, columns: [], colors: [], highest: PLOT_BOTTOM_PX, plotTop: PLOT_TOP_PX, crosshairX: null, crosshairMs: 0 }

  constructor(private readonly box: HTMLElement, base: HTMLCanvasElement, overlay: HTMLCanvasElement) {
    this.palette = readStripPalette(document.documentElement)
    const onResize = (): void => undefined
    this.base = new CanvasSurface(base, { onResize, onFrame: (ctx, _now, width, height) => this.drawBase(ctx, width, height) })
    this.overlay = new CanvasSurface(overlay, { onResize, onFrame: (ctx, _now, width, height) => this.drawCrosshair(ctx, width, height) })
  }

  destroy(): void {
    this.base.destroy()
    this.overlay.destroy()
  }

  setData(data: ChartData): void {
    this.data = data
    this.base.wake()
    this.overlay.wake()
  }

  setHover(index: number): void {
    if (index === this.hover) return
    this.hover = index
    this.overlay.wake()
  }

  private publish(change: Partial<DotChartState>): void {
    this.state = { ...this.state, ...change }
    queueMicrotask(() => {
      this.box.dataset['state'] = JSON.stringify(this.state)
    })
  }

  private drawBase(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
    const data = this.data
    if (data === null) return false
    const { metric, per, buckets, timeZone } = data
    const p = this.palette
    ctx.clearRect(0, 0, width, height)
    ctx.font = `11px ${p.fontMono}`
    ctx.lineWidth = 1

    // The value axis: a faint line and a label every five dots, the baseline stronger.
    for (let row = 0; row <= DOTS_MAX; row += TICK_DOTS) {
      const y = PLOT_BOTTOM_PX - row * DOT_STEP_PX
      ctx.strokeStyle = row === 0 ? p.borderStrong : p.grid
      ctx.beginPath()
      ctx.moveTo(PLOT_LEFT_PX, y + 0.5)
      ctx.lineTo(width - PLOT_RIGHT_PX, y + 0.5)
      ctx.stroke()
      const label = axisText(metric, row * per)
      ctx.fillStyle = p.fgDim
      ctx.fillText(label, PLOT_LEFT_PX - 6 - ctx.measureText(label).width, y + 4)
    }

    const cell = (width - PLOT_LEFT_PX - PLOT_RIGHT_PX) / Math.max(1, buckets.length)
    const radius = Math.min(DOT_RADIUS_PX, Math.max(0.6, cell * 0.42))
    const seen = new Set<string>()
    let tallest = 0
    this.dots.clear()
    const columns = buckets.map((bucket, i) => {
      const x = columnX(width, buckets.length, i)
      const colors = dotColors(bucket.breakdown, per)
      for (const [j, color] of colors.entries()) {
        this.dots.add(color, 1, x, PLOT_BOTTOM_PX - (j + 0.5) * DOT_STEP_PX, radius)
        seen.add(color)
      }
      tallest = Math.max(tallest, colors.length)
      const unmeasured = metric === 'tokens' && tokensUnmeasured(bucket)
      if (unmeasured) {
        // Runs with no token count: a dash on the baseline, not the blank of a day at zero.
        ctx.fillStyle = p.fgDim
        ctx.fillText('—', x - ctx.measureText('—').width / 2, PLOT_BOTTOM_PX - 3)
      }
      return { start: Number(bucket.bucketStart), x, value: bucket.breakdown.reduce((n, s) => n + s.value, 0), dots: colors.length, unmeasured }
    })
    this.dots.fill(ctx)

    this.drawDates(ctx, width, buckets, timeZone)
    this.publish({ per, columns, colors: [...seen], highest: PLOT_BOTTOM_PX - tallest * DOT_STEP_PX })
    return false
  }

  /** Dates under the columns, from the last back, leaving out any that would touch the next. */
  private drawDates(ctx: CanvasRenderingContext2D, width: number, buckets: readonly TrendBucketPoint[], timeZone: string): void {
    const withYear = spansYears(buckets, timeZone)
    const ticks = buckets.length <= 6 ? [...buckets.keys()] : tickIndices(buckets.length)
    let limit = width
    ctx.fillStyle = this.palette.fgDim
    for (const i of ticks.reverse()) {
      const bucket = buckets[i]
      if (bucket === undefined) continue
      const text = dayText(timeZone, bucket.bucketStart, withYear)
      const w = ctx.measureText(text).width
      const x = Math.min(width - w - 2, columnX(width, buckets.length, i) - w / 2)
      if (x + w > limit) continue
      ctx.fillText(text, x, PLOT_BOTTOM_PX + 16)
      limit = x - 8
    }
  }

  private drawCrosshair(ctx: CanvasRenderingContext2D, width: number, height: number): boolean {
    const start = performance.now()
    ctx.clearRect(0, 0, width, height)
    const count = this.data?.buckets.length ?? 0
    const shown = this.hover >= 0 && this.hover < count
    const x = shown ? Math.floor(columnX(width, count, this.hover)) + 0.5 : null
    if (x !== null) {
      ctx.strokeStyle = this.palette.focus
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(x, PLOT_TOP_PX - 4)
      ctx.lineTo(x, PLOT_BOTTOM_PX)
      ctx.stroke()
    }
    this.publish({ crosshairX: x, crosshairMs: performance.now() - start })
    return false
  }
}

/** True when the buckets start in more than one year: dates then carry their year. */
export function spansYears(buckets: readonly Pick<TrendBucket, 'bucketStart'>[], timeZone: string): boolean {
  const first = buckets[0]
  const last = buckets.at(-1)
  const year = (t: Instant): string => dayText(timeZone, t, true).slice(-4)
  return first !== undefined && last !== undefined && year(first.bucketStart) !== year(last.bucketStart)
}

/* --------------------------------------------------------------- chart -- */

export function DotChart({ title, metric, granularity, buckets, timeZone, hoveredBucketStart, loading = false, onHoverBucket, onPickBucket }: DotChartProps) {
  const boxRef = useRef<HTMLDivElement>(null)
  const baseRef = useRef<HTMLCanvasElement>(null)
  const overlayRef = useRef<HTMLCanvasElement>(null)
  const sceneRef = useRef<DotChartScene | null>(null)
  const titleId = useId()
  const per = unitsPerDot(metric, Math.max(0, ...buckets.map((b) => b.breakdown.reduce((n, s) => n + s.value, 0))))
  const hovered = buckets.findIndex((b) => b.bucketStart === hoveredBucketStart)

  useEffect(() => {
    if (boxRef.current === null || baseRef.current === null || overlayRef.current === null) return
    const scene = new DotChartScene(boxRef.current, baseRef.current, overlayRef.current)
    sceneRef.current = scene
    return () => {
      sceneRef.current = null
      scene.destroy()
    }
  }, [])
  useEffect(() => {
    sceneRef.current?.setData({ metric, per, buckets, timeZone })
  }, [metric, per, buckets, timeZone])
  useEffect(() => {
    sceneRef.current?.setHover(hovered)
  }, [hovered])

  const pick = (index: number): void => {
    const bucket = buckets[index]
    if (bucket !== undefined) onPickBucket(bucket)
  }
  const indexAt = (event: MouseEvent<HTMLDivElement>): number => {
    const box = event.currentTarget.getBoundingClientRect()
    const span = box.width - PLOT_LEFT_PX - PLOT_RIGHT_PX
    const at = Math.floor(((event.clientX - box.left - PLOT_LEFT_PX) / span) * buckets.length)
    return Math.min(buckets.length - 1, Math.max(0, at))
  }
  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const index = indexAt(event)
    const bucket = buckets[index]
    if (bucket !== undefined && index !== hovered) onHoverBucket(bucket)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const last = buckets.length - 1
    // With no crosshair yet, either arrow starts at the newest bucket.
    const next = { ArrowLeft: hovered < 0 ? last : Math.max(0, hovered - 1), ArrowRight: hovered < 0 ? last : Math.min(last, hovered + 1), Home: 0, End: last }[event.key]
    if (next === undefined) return
    event.preventDefault()
    pick(next)
  }

  const empty = buckets.every((b) => b.runCount === 0)
  return (
    <section aria-labelledby={titleId} data-testid={`trend-${metric}`}>
      <div className="mb-1 flex items-baseline justify-between font-mono text-micro">
        <h3 id={titleId} className="m-0 text-micro font-medium text-rx-fg">{title}</h3>
        {loading || empty ? null : <span className="font-normal text-rx-dim">1 dot = {perText(metric, per)}</span>}
      </div>
      <div
        ref={boxRef}
        role="application"
        tabIndex={0}
        aria-label={`${title}: Left and Right step by ${granularity}`}
        data-testid="dot-chart"
        className="relative rounded-sm focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-rx-focus"
        style={{ height: CHART_HEIGHT_PX }}
        onPointerMove={onPointerMove}
        onPointerLeave={() => {
          onHoverBucket(null)
        }}
        onClick={(event) => {
          pick(indexAt(event))
        }}
        onKeyDown={onKeyDown}
      >
        <canvas ref={baseRef} aria-hidden="true" className="absolute inset-0 block h-full w-full" />
        <canvas ref={overlayRef} aria-hidden="true" className="absolute inset-0 block h-full w-full" />
        {loading || empty ? (
          <p className="pointer-events-none absolute inset-0 m-0 grid place-items-center font-mono text-data text-rx-dim">
            {loading ? 'Loading trends…' : 'No runs in period'}
          </p>
        ) : null}
      </div>
    </section>
  )
}
