// `Sparkline`: one dot a day in a Compare table row, over a band for each period.
//
// The bands follow the periods' own dates, not an assumed split. A line marks each edge a period
// has inside the chart: one line where the periods touch, two with a bare stretch between them
// where there is a gap, and two around the part both bands cover where they overlap.
//
// A day the logs do not measure gets a dashed stretch of baseline and no dot. A series with no
// measured figure at all is one dashed line. What was drawn goes to `data-state`, as JSON figures.

import type { Instant } from 'agent-logs'
import { addDays, startOfDay } from 'date-fns'
import { useEffect, useRef, useState } from 'react'
import type { PointerEvent } from 'react'

import { Tooltip } from '@/components/primitives/tooltip'

import { ArcBuckets, CanvasSurface } from '../canvas'
import type { CompareMetric, DateRangeValue } from '../reader/api'
import { tokenValue } from '../tokens/tokens'

export type SparklinePoint = CompareMetric['dailySparkline'][number]

const HEIGHT_PX = 26
const DOT_RADIUS_PX = 1.5
const TOP_PX = 4
const BASELINE_PX = HEIGHT_PX - 4

const BAND_A = 'rgba(167, 139, 250, 0.08)'
const BAND_B = { neutral: 'rgba(255, 255, 255, 0.05)', good: 'rgba(74, 222, 128, 0.08)', bad: 'rgba(248, 113, 113, 0.08)' } as const

// Canvas needs the color itself; looked up once, not per dot.
const EDGE = tokenValue('--rx-fg-dim')
const MUTED = tokenValue('--rx-fg-muted')
const DOT_INSIDE = tokenValue('--rx-fg')
const DOT_OUTSIDE = tokenValue('--rx-fg-dim')

type Span = readonly [from: number, to: number]

export interface SparkShape {
  readonly bandA: Span
  readonly bandB: Span
  /** Where a period starts or ends inside the chart. */
  readonly edges: readonly number[]
  /** `inside` is false for a day in neither period. */
  readonly dots: readonly { readonly x: number; readonly y: number; readonly inside: boolean }[]
  /** Stretches of baseline over unmeasured days. */
  readonly dashes: readonly Span[]
  /** Every day is a measured zero. */
  readonly empty: boolean
}

/** Some day is unmeasured and no day has a figure above zero: the zeros are only days without runs. */
export const isUnmeasured = (points: readonly SparklinePoint[]): boolean =>
  points.some((p) => p.value === null) && !points.some((p) => p.value !== null && p.value > 0)

/** The chart's places in CSS px. Each local day takes the same width, whatever a clock change does to its hours. */
export function sparkShape(points: readonly SparklinePoint[], periodA: DateRangeValue, periodB: DateRangeValue, width: number): SparkShape {
  const cell = width / Math.max(1, points.length)
  const xOf = (t: Instant): number => {
    const i = points.findLastIndex((p) => p.date <= t)
    const day = points[i]?.date
    if (day === undefined) return 0
    const next = points[i + 1]?.date ?? startOfDay(addDays(day, 1)).getTime()
    return cell * (i + Math.min(1, (t - day) / (next - day)))
  }
  const bandA: Span = [xOf(periodA.start), xOf(periodA.end)]
  const bandB: Span = [xOf(periodB.start), xOf(periodB.end)]
  const edges = [...new Set([...bandA, ...bandB])].filter((x) => x > 0.5 && x < width - 0.5).sort((a, b) => a - b)
  if (isUnmeasured(points)) return { bandA, bandB, edges, dots: [], dashes: [[0, width]], empty: false }

  const known = points.flatMap((p) => p.value ?? [])
  const min = Math.min(...known)
  const max = Math.max(...known)
  const yOf = (value: number): number => {
    if (max === 0) return BASELINE_PX
    // One figure all along is not a low one: it sits mid-height.
    return BASELINE_PX - (max === min ? 0.5 : (value - min) / (max - min)) * (BASELINE_PX - TOP_PX)
  }
  const dots: SparkShape['dots'][number][] = []
  const dashes: [number, number][] = []
  for (const [i, { value }] of points.entries()) {
    const x = (i + 0.5) * cell
    if (value !== null) {
      const inside = [bandA, bandB].some(([from, to]) => x >= from && x < to)
      dots.push({ x, y: yOf(value), inside })
      continue
    }
    const last = dashes.at(-1)
    if (last !== undefined && points[i - 1]?.value === null) last[1] = (i + 1) * cell
    else dashes.push([i * cell, (i + 1) * cell])
  }
  return { bandA, bandB, edges, dots, dashes, empty: max === 0 }
}

/** What the canvas shows, for `data-state` and the check. */
export interface SparklineState extends SparkShape {
  readonly points: number
  readonly tone: keyof typeof BAND_B
  /** JS time of the last draw. */
  readonly drawMs: number
}

function draw(ctx: CanvasRenderingContext2D, buckets: ArcBuckets, shape: SparkShape, width: number, count: number, tone: SparklineState['tone']): void {
  ctx.clearRect(0, 0, width, HEIGHT_PX)
  for (const [color, [from, to]] of [[BAND_A, shape.bandA], [BAND_B[tone], shape.bandB]] as const) {
    ctx.fillStyle = color
    ctx.fillRect(from, 0, to - from, HEIGHT_PX)
  }
  ctx.lineWidth = 1
  ctx.strokeStyle = EDGE
  ctx.beginPath()
  for (const edge of shape.edges) {
    const x = Math.floor(edge) + 0.5
    ctx.moveTo(x, 0)
    ctx.lineTo(x, HEIGHT_PX)
  }
  ctx.stroke()
  if (shape.dashes.length > 0) {
    ctx.strokeStyle = MUTED
    ctx.setLineDash([3, 3])
    ctx.beginPath()
    for (const [from, to] of shape.dashes) {
      ctx.moveTo(from, BASELINE_PX + 0.5)
      ctx.lineTo(to, BASELINE_PX + 0.5)
    }
    ctx.stroke()
    ctx.setLineDash([])
  }
  // A year of days leaves less than a dot's width each.
  const radius = Math.min(DOT_RADIUS_PX, Math.max(0.75, (width / Math.max(1, count)) * 0.45))
  buckets.clear()
  for (const { x, y, inside } of shape.dots) buckets.add(shape.empty ? MUTED : inside ? DOT_INSIDE : DOT_OUTSIDE, 1, x, y, radius)
  buckets.fill(ctx)
}

export interface SparklineProps {
  readonly points: readonly SparklinePoint[]
  readonly periodA: DateRangeValue
  readonly periodB: DateRangeValue
  /** Tints Period B's band where a change is good or bad. */
  readonly tone: SparklineState['tone']
  readonly ariaLabel: string
  /** A day's card, `Nov 10: 4 runs`. */
  readonly pointText: (point: SparklinePoint) => string
}

export function Sparkline({ points, periodA, periodB, tone, ariaLabel, pointText }: SparklineProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [hovered, setHovered] = useState<{ readonly index: number; readonly x: number; readonly y: number } | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    const buckets = new ArcBuckets()
    const surface = new CanvasSurface(canvas, {
      onResize: () => undefined,
      onFrame: (ctx, _now, width) => {
        const start = performance.now()
        const shape = sparkShape(points, periodA, periodB, width)
        draw(ctx, buckets, shape, width, points.length, tone)
        const state: SparklineState = { ...shape, points: points.length, tone, drawMs: performance.now() - start }
        canvas.dataset['state'] = JSON.stringify(state)
        return false
      },
    })
    return () => {
      surface.destroy()
    }
  }, [points, periodA, periodB, tone])

  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>): void => {
    const box = event.currentTarget.getBoundingClientRect()
    const index = Math.min(points.length - 1, Math.max(0, Math.floor(((event.clientX - box.left) / box.width) * points.length)))
    if (index !== hovered?.index) setHovered({ index, x: event.clientX, y: event.clientY })
  }
  const point = hovered === null ? undefined : points[hovered.index]
  return (
    <>
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={ariaLabel}
        data-testid="sparkline"
        className="block w-full"
        style={{ height: HEIGHT_PX }}
        onPointerMove={onPointerMove}
        onPointerLeave={() => {
          setHovered(null)
        }}
      />
      <Tooltip open={point !== undefined} anchor={hovered} content={point === undefined ? null : pointText(point)} />
    </>
  )
}
