// The river's drawing model: what one frame draws and where, with no canvas.
//
// Left to right is clock time on the squeezed axis (./axis.ts). The main stream runs straight at
// `y0`. Each idle gap is a 26 px break, at the same x on the stream and on the axis, with nothing
// drawn inside it. Each wait on a person cuts the stream with a dashed gap and has no dot. A wait
// that lies mostly inside an idle gap is squeezed with it: the break carries the wait's label in
// the wait color, and no dashed gap is drawn.
//
// Each step is a dot colored by its tool and sized by its tokens (`dotRadius`); a step whose
// tokens the log does not give draws at 2.5 px. Labels sit above the stream, on a second row
// when the first has no room, and are left out when neither has. A long run shows them once
// 12 h of active time or less is in view. Clock times sit under the axis; the times either side
// of a break read outward from it.
//
// Each sub-agent has its own lane above or below the stream (`SubAgent.lane`), joined to it by
// stems from its spawn dot to its end; a sub-agent's own sub-agent hangs from its parent's lane.
// The stream is faint while the main agent waits on a sub-agent (`blocking`). Past eight lanes a
// side, outer lanes stack faint on the eighth.
//
// A long run's sub-agents are grouped by hour while the median one in view would draw narrower
// than `GROUP_PX`: each hour is one mark off the stream with its count, until the view is zoomed in
// enough or the hour is opened (`Fold`). The whole view decides at once.
//
// `riverLayout` does the work that depends on the data and the width; `riverFrame` the work that
// depends on the view, and runs every frame, so nothing in it grows with the square of a run. Both
// are pure, so tests read what is drawn without a canvas.

import type { SessionId, ToolCategory } from 'agent-logs'

import { durationText } from '@/lib/time-format'

import type { RecordRow, StepRow } from '../reader/api'
import { dotRadius, squeezedAxis, uOf } from './axis'
import type { SqueezedAxis, ViewSpan } from './axis'

/** The plot's margin, left and right. */
export const PLOT_INSET_PX = 30
/** The band at the top that holds the legend. */
export const LEGEND_BAND_PX = 34
/** The axis line's distance from the bottom edge; its times sit under it. */
export const AXIS_FROM_BOTTOM_PX = 30
/** A label's baseline sits this far above the stream; one with no room there goes on a second row. */
export const LABEL_RISE_PX = 12
const LABEL_ROWS = [LABEL_RISE_PX, LABEL_RISE_PX + 15] as const
/** The least room between two labels, or two times on the axis. */
export const LABEL_GAP_PX = 10
/** A long run labels its waits and idle once this much active time or less is in view. */
export const LONG_LABELS_IN_VIEW_MS = 12 * 60 * 60 * 1000
/** A dot this far past either edge of the plot is not drawn. */
const DOT_OVERDRAW_PX = 8
/** Times on the axis stand at least this far apart. */
const TICK_MIN_PX = 80

/** Lanes a side before the outer ones stack. */
export const LANES_SHOWN = 8
const LANE_SPACING = { short: 34, long: 30 } as const
/** Room kept between the outer lane and the legend or the axis. */
const LANE_MARGIN_PX = 8
/** Lanes closer than this carry no name. */
const LANE_LABEL_MIN_SPACING_PX = 13

/** Sub-agents narrower than this, in px, are grouped by hour. */
export const GROUP_PX = 4
/** A group's mark stands this far off the stream. */
const GLYPH_RISE_PX = 20
const GLYPH_REACH_PX = 8
/** Two counts closer than this read as one number. */
const GLYPH_COUNT_GAP_PX = 14
/** Failures, or limit stops, closer than this share one mark. */
export const MARK_JOIN_PX = 12
/** A limit stop's words sit on this line, under the playhead's. */
const LIMIT_TEXT_PX = LEGEND_BAND_PX + 20

/** Which hours of a grouped run are open: those in `hours`, or every one. */
export interface Fold {
  readonly all: boolean
  readonly hours: ReadonlySet<number>
}

export const FOLDED: Fold = { all: false, hours: new Set() }

/** One hour of sub-agents, as the reply gives it. */
export interface RiverGroup {
  readonly bucketStart: number
  readonly startedAt: number
  readonly subAgentIds: readonly string[]
  readonly subAgentCount: number
}

export interface GlyphMark {
  readonly bucket: number
  readonly count: number
  readonly x: number
  readonly y: number
  /** The count's place, or null where it would sit on its neighbor's. */
  readonly label: { readonly x: number; readonly y: number } | null
}

/** A step as the river draws it. `tokens` is null when the log does not give them. */
export interface RiverStep {
  readonly id: string
  readonly sequenceIndex: number
  readonly category: ToolCategory
  readonly startedAt: number
  readonly tokens: number | null
  /** The sub-agent that took the step; null or left out on the main stream. */
  readonly agent?: string | null
}

/** One sub-agent, as the reply gives it. `parentId` is null when the main agent spawned it. */
export interface RiverSubAgent {
  readonly id: string
  readonly parentId: string | null
  readonly spawnStepId: string | null
  readonly agentType: string | null
  readonly startedAt: number
  readonly endedAt: number
  readonly stepCount: number
  readonly blocking: boolean
  readonly lane: number
}

/** A step from the reader, with the row the tooltip reads. */
export interface ReaderStep extends RiverStep {
  readonly row: StepRow
}

export interface RiverSpan {
  readonly id: string
  readonly startedAt: number
  readonly endedAt: number
}

export interface RiverGap extends RiverSpan {
  readonly includesWait: boolean
}

export interface RiverData {
  readonly start: number
  readonly end: number
  readonly mode: 'short' | 'long'
  /** The steps drawn, the main stream's and the sub-agents', in time order. */
  readonly steps: readonly RiverStep[]
  readonly subAgents?: readonly RiverSubAgent[]
  /** The sub-agents by the hour each started in. */
  readonly groups?: readonly RiverGroup[]
  readonly waits: readonly RiverSpan[]
  readonly idleGaps: readonly RiverGap[]
  /** When each failed step started, in time order, read or not. */
  readonly failures?: readonly number[]
  /** When the runner stopped at a limit, in time order. */
  readonly limitStops?: readonly number[]
}

/** Each sub-agent's name: its type when the log gives one, else a letter in start order. */
export function agentNames(subAgents: readonly Pick<RiverSubAgent, 'id' | 'agentType' | 'startedAt'>[]): ReadonlyMap<string, string> {
  const letters = (n: number): string => (n < 26 ? '' : letters(Math.floor(n / 26) - 1)) + String.fromCharCode(65 + (n % 26))
  const ordered = [...subAgents].sort((a, b) => a.startedAt - b.startedAt)
  return new Map(ordered.map((a, i) => [a.id, a.agentType ?? `sub-agent ${letters(i)}`]))
}

/** The steps from the reader's rows, in time order; waits are left out. */
export function riverStepsOf(rows: readonly RecordRow[], root: SessionId): ReaderStep[] {
  const out: ReaderStep[] = []
  for (const r of rows) {
    if (r.kind !== 'step') continue
    const s = r.step
    out.push({
      agent: s.sessionId === root ? null : s.sessionId,
      id: s.id,
      sequenceIndex: s.sequenceIndex,
      category: s.category,
      startedAt: s.startedAt,
      tokens: s.tokenShare.kind === 'measured' ? s.tokenShareTotal : null,
      row: s,
    })
  }
  return out.sort(byTime)
}

export const byTime = (a: RiverStep, b: RiverStep): number => a.startedAt - b.startedAt || a.sequenceIndex - b.sequenceIndex

export interface RiverLayout {
  readonly data: RiverData
  readonly axis: SqueezedAxis
  readonly width: number
  readonly plotWidth: number
  /** Each step's place on the axis, in the order of `data.steps`. */
  readonly stepU: Float64Array
  /** Waits drawn as dashed gaps, with their place on the axis. */
  readonly waitSpans: readonly { readonly id: string; readonly u0: number; readonly u1: number; readonly label: string }[]
  /** Breaks, with the label each carries and whether it holds a wait. */
  readonly breakSpans: readonly { readonly id: string; readonly u0: number; readonly u1: number; readonly label: string; readonly wait: boolean; readonly waits: readonly string[] }[]
  /** The stream's and the axis's pieces, in u, less the breaks. */
  readonly streamPieces: readonly Piece[]
  readonly axisPieces: readonly Piece[]
  /** Waits squeezed inside a break. */
  readonly waitsInBreaks: readonly string[]
  /** The break index each squeezed wait was assigned to, in `data.waits` order. */
  readonly waitBreaks: readonly number[]
  readonly laneSpans: readonly LaneSpan[]
  /** Where the main agent waited on a sub-agent. */
  readonly faintSpans: readonly { readonly u0: number; readonly u1: number }[]
  /** The most lanes on one side. */
  readonly lanesAtPeak: number
}

/** A stretch of a line between breaks, all of one kind. */
export interface Piece {
  u0: number
  u1: number
  readonly kind: 'stream' | 'wait' | 'faint'
}

export interface LaneSpan {
  readonly agent: RiverSubAgent
  readonly name: string
  /** From the spawn dot (or the start, when the log gives no spawn step) to the end. */
  readonly u0: number
  readonly u1: number
  /** The log gives no spawn step on the main stream, so the start marks itself. */
  readonly ownMark: boolean
}

const overlap = (a0: number, a1: number, b0: number, b1: number): number => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0))

export function riverLayout(data: RiverData, width: number): RiverLayout {
  const plotWidth = Math.max(1, width - 2 * PLOT_INSET_PX)
  const axis = squeezedAxis(data.start, data.end, data.idleGaps, plotWidth)
  const stepU = new Float64Array(data.steps.length)
  for (const [i, s] of data.steps.entries()) stepU[i] = uOf(axis, s.startedAt)

  // A wait goes inside the break that holds most of it, when that is more than half of it.
  const waitsOf = new Map<number, RiverSpan[]>()
  const waitSpans: RiverLayout['waitSpans'][number][] = []
  const waitsInBreaks: string[] = []
  const waitBreaks: number[] = []
  for (const w of data.waits) {
    const length = Math.max(0, w.endedAt - w.startedAt)
    let best = -1
    let most = 0
    for (const [i, b] of axis.breaks.entries()) {
      const o = overlap(w.startedAt, w.endedAt, b.t0, b.t1)
      if (o > most) {
        most = o
        best = i
      }
    }
    if (best >= 0 && most * 2 > length) {
      waitsOf.set(best, [...(waitsOf.get(best) ?? []), w])
      waitsInBreaks.push(w.id)
      waitBreaks.push(best)
      continue
    }
    waitBreaks.push(-1)
    waitSpans.push({ id: w.id, u0: uOf(axis, w.startedAt), u1: uOf(axis, w.endedAt), label: `waited on you ${durationText(length)}` })
  }
  const gapIds = [...data.idleGaps].sort((a, b) => a.startedAt - b.startedAt)
  const breakSpans = axis.breaks.map((b, i) => {
    const held = waitsOf.get(i)
    const id = gapIds.find((g) => overlap(g.startedAt, g.endedAt, b.t0, b.t1) > 0)?.id ?? `break-${String(i)}`
    return held === undefined
      ? { id, u0: b.u0, u1: b.u1, label: `idle ${durationText(b.t1 - b.t0)}`, wait: false, waits: [] }
      : { id, u0: b.u0, u1: b.u1, label: `waited on you ${durationText(held.reduce((n, w) => n + (w.endedAt - w.startedAt), 0))}`, wait: true, waits: held.map((w) => w.id) }
  })
  const subAgents = data.subAgents ?? []
  const names = agentNames(subAgents)
  const spawnedAt = new Map(data.steps.map((s) => [s.id, s.startedAt]))
  const laneSpans = [...subAgents]
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((agent): LaneSpan => {
      const spawn = agent.spawnStepId === null ? undefined : spawnedAt.get(agent.spawnStepId)
      return {
        agent,
        name: names.get(agent.id) ?? agent.id,
        u0: uOf(axis, spawn ?? agent.startedAt),
        u1: uOf(axis, agent.endedAt),
        ownMark: spawn === undefined && agent.parentId === null,
      }
    })
  // Only the main agent's own sub-agents leave it waiting; overlapping ones join.
  const faintSpans: { u0: number; u1: number }[] = []
  for (const a of subAgents.filter((x) => x.blocking && x.parentId === null).sort((a, b) => a.startedAt - b.startedAt)) {
    const u0 = uOf(axis, a.startedAt)
    const u1 = uOf(axis, a.endedAt)
    const last = faintSpans.at(-1)
    if (last !== undefined && u0 <= last.u1) last.u1 = Math.max(last.u1, u1)
    else faintSpans.push({ u0, u1 })
  }
  const lanesAtPeak = subAgents.reduce((n, a) => Math.max(n, Math.abs(a.lane)), 0)
  const streamPieces = pieces(breakSpans, waitSpans, faintSpans)
  const axisPieces = pieces(breakSpans, null)
  return { data, axis, width, plotWidth, stepU, waitSpans, breakSpans, streamPieces, axisPieces, waitsInBreaks, waitBreaks, laneSpans, faintSpans, lanesAtPeak }
}

export interface DotMark {
  /** The step's place in `data.steps`. */
  readonly index: number
  readonly x: number
  readonly y: number
  readonly r: number
}

export interface LineSegment {
  readonly x0: number
  readonly x1: number
  /** `wait`: a dashed gap in the stream, in the wait color. `faint`: waiting on a sub-agent. */
  readonly kind: 'stream' | 'wait' | 'faint'
}

export interface LaneMark {
  readonly id: string
  readonly x0: number
  readonly x1: number
  readonly y: number
  /** The line the stems rise from: the stream, or the parent's lane. */
  readonly fromY: number
  /** Past eight lanes a side. */
  readonly faint: boolean
}

export interface WaitMark {
  readonly id: string
  readonly x0: number
  readonly x1: number
}

export interface BreakMark {
  readonly id: string
  /** Where the stream stops and starts again either side of the break. */
  readonly stream: { readonly x0: number; readonly x1: number }
  /** The same on the axis. */
  readonly axis: { readonly x0: number; readonly x1: number }
  readonly wait: boolean
  /** The waits squeezed inside it. */
  readonly waits: readonly string[]
}

export interface LabelMark {
  readonly kind: 'wait' | 'idle'
  readonly text: string
  /** The left edge of the text, and its baseline. */
  readonly x: number
  readonly y: number
}

export interface Tick {
  /** The tick mark on the axis. */
  readonly x: number
  readonly label: string
  /** The left edge of the time's text. */
  readonly labelX: number
}

/** Failures at one place: crosses stacked over the axis. */
export interface FailureMark {
  readonly x: number
  readonly count: number
  /** The left edge of the count, or null for one failure or where it has no room. */
  readonly labelX: number | null
}

export interface LimitMark {
  readonly x: number
  readonly count: number
  /** Its words, or null where they would sit on the last ones. */
  readonly label: { readonly text: string; readonly x: number; readonly y: number } | null
}

export interface RiverFrame {
  readonly width: number
  readonly height: number
  readonly left: number
  readonly plotWidth: number
  readonly y0: number
  readonly axisY: number
  readonly segments: readonly LineSegment[]
  readonly axisSegments: readonly LineSegment[]
  readonly dots: readonly DotMark[]
  readonly waits: readonly WaitMark[]
  readonly breaks: readonly BreakMark[]
  /** Waits squeezed inside a break that is in view. */
  readonly waitsInBreaks: readonly string[]
  readonly labels: readonly LabelMark[]
  readonly ticks: readonly Tick[]
  readonly lanes: readonly LaneMark[]
  /** Starts with no spawn step to carry the dot. */
  readonly spawns: readonly { readonly id: string; readonly x: number; readonly y: number }[]
  readonly laneLabels: readonly { readonly id: string; readonly text: string; readonly x: number; readonly y: number }[]
  /** Set when lanes past eight a side are stacked. */
  readonly laneNote: string | null
  /** The hours drawn as one mark each. */
  readonly glyphs: readonly GlyphMark[]
  readonly failures: readonly FailureMark[]
  readonly limitStops: readonly LimitMark[]
  /** The median on-screen width of the sub-agents in view; null with none in view. */
  readonly pxPerSubAgent: number | null
}

export interface FrameOptions {
  /** A label's width in px, as the canvas measures it. */
  readonly measure: (text: string) => number
  /** The zone clock times are written in; the system's when not given. */
  readonly timeZone?: string
  /** Which hours are open; none when not given. */
  readonly fold?: Fold
}

const spanOf = (view: ViewSpan): number => Math.max(1e-9, view.endU - view.startU)

/** The stream's place: midway between the legend band and the axis. */
export function streamY(height: number): number {
  return Math.round((LEGEND_BAND_PX + (height - AXIS_FROM_BOTTOM_PX)) / 2)
}

/**
 * Pieces of [0, 1] in u, less the breaks; each piece is `wait` where a drawn wait covers it.
 * Adjacent pieces of one kind join.
 */
function pieces(
  breaks: RiverLayout['breakSpans'],
  waits: RiverLayout['waitSpans'] | null,
  faint: RiverLayout['faintSpans'] = [],
): Piece[] {
  const edges = new Set<number>([0, 1])
  for (const b of breaks) edges.add(b.u0).add(b.u1)
  for (const w of [...(waits ?? []), ...faint]) edges.add(Math.max(0, Math.min(1, w.u0))).add(Math.max(0, Math.min(1, w.u1)))
  const sorted = [...edges].sort((a, b) => a - b)
  const out: Piece[] = []
  for (let i = 1; i < sorted.length; i += 1) {
    const a = sorted[i - 1] ?? 0
    const b = sorted[i] ?? 0
    if (b <= a) continue
    const m = (a + b) / 2
    if (breaks.some((k) => m > k.u0 && m < k.u1)) continue
    const kind = waits?.some((w) => m > w.u0 && m < w.u1) === true ? 'wait' : faint.some((f) => m > f.u0 && m < f.u1) ? 'faint' : 'stream'
    const last = out.at(-1)
    if (last?.kind === kind && Math.abs(last.u1 - a) < 1e-12) last.u1 = b
    else out.push({ u0: a, u1: b, kind })
  }
  // A run of one instant still draws its line.
  if (out.length === 0) out.push({ u0: 0, u1: 1, kind: 'stream' })
  return out
}

const NICE_STEPS_MS = [10, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map((s) => s * 1000)

function clockFormat(timeZone: string | undefined, seconds: boolean): { readonly time: Intl.DateTimeFormat; readonly day: Intl.DateTimeFormat } {
  const zone = timeZone === undefined ? {} : { timeZone }
  return {
    time: new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}), hourCycle: 'h23', ...zone }),
    day: new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', ...zone }),
  }
}

/**
 * The clock times under the axis. Each stretch's two ends come first, reading outward from any
 * break beside them; then round times fill the room left, never closer than `TICK_MIN_PX`. On a
 * run over more than one day, the first time of each day carries its date.
 */
function ticksOf(layout: RiverLayout, view: ViewSpan, left: number, measure: (text: string) => number, timeZone: string | undefined): Tick[] {
  const { axis, plotWidth } = layout
  const span = spanOf(view)
  const x = (u: number): number => left + ((u - view.startU) / span) * plotWidth
  // Px per ms: every stretch shares one rate.
  const rated = axis.stretches.find((s) => s.t1 > s.t0)
  const rate = rated === undefined ? 0 : ((rated.u1 - rated.u0) / (rated.t1 - rated.t0)) * (plotWidth / span)
  const stepMs = NICE_STEPS_MS.find((ms) => ms * rate >= TICK_MIN_PX) ?? NICE_STEPS_MS.at(-1) ?? 86_400_000
  // Seconds show once round times fall closer than a minute apart.
  const seconds = stepMs < 60_000
  const fmt = clockFormat(timeZone, seconds)
  const days = fmt.day.format(axis.start) !== fmt.day.format(axis.end)

  interface Candidate {
    readonly t: number
    readonly x: number
    readonly align: 'start' | 'center' | 'end'
  }
  const edges: Candidate[] = []
  const fills: Candidate[] = []
  for (const s of axis.stretches) {
    if (s.u1 < view.startU || s.u0 > view.endU) continue
    edges.push({ t: s.t0, x: x(s.u0), align: 'start' })
    if (s.t1 > s.t0) edges.push({ t: s.t1, x: x(s.u1), align: 'end' })
    if (rate <= 0) continue
    for (let t = Math.ceil(s.t0 / stepMs) * stepMs; t < s.t1; t += stepMs) {
      if (t <= s.t0) continue
      fills.push({ t, x: x(s.u0 + ((t - s.t0) / (s.t1 - s.t0)) * (s.u1 - s.u0)), align: 'center' })
    }
  }
  const lo = left - 0.5
  const hi = left + plotWidth + 0.5
  const placed: { c: Candidate; x0: number; x1: number }[] = []
  const fits = (x0: number, x1: number): boolean => placed.every((p) => x1 + LABEL_GAP_PX <= p.x0 || x0 >= p.x1 + LABEL_GAP_PX)
  // The label's text is written once its neighbors are known (a date on a day's first time);
  // the room is judged with the longer text, so a time never grows into its neighbor.
  const room = (c: Candidate): { x0: number; x1: number } => {
    const w = measure(`${days ? 'Nov 30 ' : ''}00:00${seconds ? ':00' : ''}`)
    const x0 = c.align === 'start' ? c.x : c.align === 'end' ? c.x - w : c.x - w / 2
    return { x0, x1: x0 + w }
  }
  for (const c of [...edges, ...fills]) {
    if (c.x < lo || c.x > hi) continue
    const r = room(c)
    if (fits(r.x0, r.x1)) placed.push({ c, ...r })
  }
  placed.sort((a, b) => a.c.x - b.c.x)
  let lastDay = ''
  let lastTime = ''
  const out: Tick[] = []
  for (const { c, x0, x1 } of placed) {
    const day = fmt.day.format(c.t)
    const time = fmt.time.format(c.t)
    // A time that reads the same as the one before it says nothing new.
    if (day === lastDay && time === lastTime) continue
    const label = days && day !== lastDay ? `${day} ${time}` : time
    lastDay = day
    lastTime = time
    const w = measure(label)
    out.push({ x: c.x, label, labelX: c.align === 'start' ? x0 : c.align === 'end' ? x1 - w : c.x - w / 2 })
  }
  return out
}

/** The median width in px of the sub-agents that reach into the view. */
export function subAgentPx(layout: RiverLayout, view: ViewSpan): number | null {
  const span = spanOf(view)
  const widths = layout.laneSpans.filter((l) => l.u1 >= view.startU && l.u0 <= view.endU).map((l) => ((l.u1 - l.u0) / span) * layout.plotWidth)
  widths.sort((a, b) => a - b)
  return widths[Math.floor(widths.length / 2)] ?? null
}

/** Times in view, those within `MARK_JOIN_PX` of a mark's first one joined to it. */
function joined(times: readonly number[], x: (time: number) => number, left: number, right: number): { readonly x: number; readonly count: number }[] {
  const out: { x: number; count: number }[] = []
  for (const t of times) {
    const at = x(t)
    if (at < left - 0.5 || at > right + 0.5) continue
    const last = out.at(-1)
    if (last !== undefined && at - last.x < MARK_JOIN_PX) last.count += 1
    else out.push({ x: at, count: 1 })
  }
  return out
}

export function riverFrame(layout: RiverLayout, view: ViewSpan, size: { readonly width: number; readonly height: number }, options: FrameOptions): RiverFrame {
  const { plotWidth } = layout
  const left = PLOT_INSET_PX
  const span = spanOf(view)
  const x = (u: number): number => left + ((u - view.startU) / span) * plotWidth
  const y0 = streamY(size.height)
  const axisY = size.height - AXIS_FROM_BOTTOM_PX
  const right = left + plotWidth
  const inView = (x0: number, x1: number): boolean => x1 >= left && x0 <= right

  // Lines stop at the plot's edges, as the axis's times do.
  const toSegments = (list: readonly Piece[]): LineSegment[] =>
    list
      .map((p) => ({ x0: x(p.u0), x1: x(p.u1), kind: p.kind }))
      .filter((s) => s.x1 > left && s.x0 < right)
      .map((s) => ({ x0: Math.max(left, s.x0), x1: Math.min(right, s.x1), kind: s.kind }))
  const segments = toSegments(layout.streamPieces)
  const axisSegments = toSegments(layout.axisPieces)

  const breaks: BreakMark[] = []
  const waitsInBreaks: string[] = []
  const labels: { kind: LabelMark['kind']; text: string; center: number }[] = []
  for (const b of layout.breakSpans) {
    const x0 = x(b.u0)
    const x1 = x(b.u1)
    if (!inView(x0, x1)) continue
    // Where the drawn lines stop and start again, read back from the segments themselves.
    const cut = (list: readonly LineSegment[]): { x0: number; x1: number } => ({
      x0: list.find((s) => Math.abs(s.x1 - x0) < 1e-6)?.x1 ?? x0,
      x1: list.find((s) => Math.abs(s.x0 - x1) < 1e-6)?.x0 ?? x1,
    })
    breaks.push({ id: b.id, stream: cut(segments), axis: cut(axisSegments), wait: b.wait, waits: b.waits })
    waitsInBreaks.push(...b.waits)
    labels.push({ kind: b.wait ? 'wait' : 'idle', text: b.label, center: (x0 + x1) / 2 })
  }
  const waits: WaitMark[] = []
  for (const w of layout.waitSpans) {
    const x0 = x(w.u0)
    const x1 = x(w.u1)
    if (!inView(x0, x1)) continue
    waits.push({ id: w.id, x0, x1 })
    labels.push({ kind: 'wait', text: w.label, center: (x0 + x1) / 2 })
  }

  // Labels left to right, each centered over its gap, on the first of two rows where it fits. On
  // a row, one that would sit on the label before it moves right while it still spans its gap's
  // middle; when neither row has room it is left out.
  labels.sort((a, b) => a.center - b.center)
  // A long run labels its gaps once a working day or less is in view; at the whole view of a
  // multi-day run every night would carry one.
  const activeMs = layout.axis.stretches.reduce((n, st) => n + (st.t1 - st.t0), 0)
  const activeU = layout.axis.stretches.reduce((n, st) => n + (st.u1 - st.u0), 0)
  const labelled = layout.data.mode === 'short' || (activeU > 0 && (span / activeU) * activeMs <= LONG_LABELS_IN_VIEW_MS)
  if (!labelled) labels.length = 0
  const kept: LabelMark[] = []
  const rightEdges = LABEL_ROWS.map(() => Number.NEGATIVE_INFINITY)
  for (const l of labels) {
    const w = options.measure(l.text)
    const want = Math.max(2, Math.min(size.width - w - 2, l.center - w / 2))
    for (const [row, rise] of LABEL_ROWS.entries()) {
      const lx = Math.max(want, (rightEdges[row] ?? 0) + LABEL_GAP_PX)
      if (lx > l.center || lx + w > size.width - 2) continue
      kept.push({ kind: l.kind, text: l.text, x: lx, y: y0 - rise })
      rightEdges[row] = lx + w
      break
    }
  }
  kept.sort((a, b) => a.x - b.x)

  // Lanes are spaced to fit the eighth between the legend and the axis.
  const mode = layout.data.mode
  const shown = Math.max(1, Math.min(LANES_SHOWN, layout.lanesAtPeak))
  const spacing = Math.max(0, Math.min(LANE_SPACING[mode], (Math.min(y0 - LEGEND_BAND_PX, axisY - y0) - LANE_MARGIN_PX) / shown))
  const laneY = (lane: number): number => y0 + Math.sign(lane) * Math.min(Math.abs(lane), LANES_SHOWN) * spacing
  // Grouped: the hours not opened draw one mark each, and their lanes and dots are left out.
  const pxPerSubAgent = subAgentPx(layout, view)
  const fold = options.fold ?? FOLDED
  const groups = layout.data.groups ?? []
  const grouped = mode === 'long' && !fold.all && pxPerSubAgent !== null && pxPerSubAgent < GROUP_PX
  const folded = grouped ? groups.filter((g) => !fold.hours.has(g.bucketStart)) : []
  const hidden = new Set(folded.flatMap((g) => g.subAgentIds))
  const yOfAgent = new Map(layout.laneSpans.filter((l) => !hidden.has(l.agent.id)).map((l) => [l.agent.id, laneY(l.agent.lane)]))

  const glyphs: GlyphMark[] = []
  const labelEnds = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY]
  const shut = new Set(folded.map((g) => g.bucketStart))
  for (const [i, g] of [...groups].sort((a, b) => a.startedAt - b.startedAt).entries()) {
    if (!shut.has(g.bucketStart)) continue
    // Sides alternate by the hour's place in the run, so a mark keeps its side as the view moves.
    const side = i % 2
    const gx = x(uOf(layout.axis, g.startedAt))
    if (gx < left || gx > right) continue
    const y = y0 + (side === 0 ? -1 : 1) * GLYPH_RISE_PX
    const width = options.measure(String(g.subAgentCount))
    const from = gx - width / 2
    const clear = from >= (labelEnds[side] ?? 0) + GLYPH_COUNT_GAP_PX
    if (clear) labelEnds[side] = from + width
    glyphs.push({ bucket: g.bucketStart, count: g.subAgentCount, x: gx, y, label: clear ? { x: from, y: side === 0 ? y - 8 : y + 16 } : null })
  }

  const lanes: LaneMark[] = []
  const spawns: { id: string; x: number; y: number }[] = []
  const laneLabels: { id: string; text: string; x: number; y: number }[] = []
  // Where the next lane on a row starts, so a name past a short lane stops before it.
  const nextStart = new Map<string, number>()
  const later = new Map<number, number>()
  for (let i = layout.laneSpans.length - 1; i >= 0; i -= 1) {
    const l = layout.laneSpans[i]
    if (l === undefined || hidden.has(l.agent.id)) continue
    nextStart.set(l.agent.id, later.get(l.agent.lane) ?? Number.POSITIVE_INFINITY)
    later.set(l.agent.lane, x(l.u0))
  }
  const namedTo = new Map<number, number>()
  for (const l of layout.laneSpans) {
    const x0 = x(l.u0)
    const x1 = x(l.u1)
    if (!inView(x0, x1) || hidden.has(l.agent.id)) continue
    const { agent } = l
    const y = laneY(agent.lane)
    const faint = Math.abs(agent.lane) > LANES_SHOWN
    lanes.push({ id: agent.id, x0, x1, y, fromY: (agent.parentId === null ? undefined : yOfAgent.get(agent.parentId)) ?? y0, faint })
    if (l.ownMark && x0 >= left && x0 <= right) spawns.push({ id: agent.id, x: x0, y: y0 })
    if (!labelled || faint || spacing < LANE_LABEL_MIN_SPACING_PX) continue
    const steps = `${String(agent.stepCount)} ${agent.stepCount === 1 ? 'step' : 'steps'}`
    // The name may run past its lane, as far as the next lane on the row or the plot's edge.
    const from = Math.max(left, x0, namedTo.get(agent.lane) ?? left) + 4
    const room = Math.min(right, nextStart.get(agent.id) ?? right)
    const text = [`${l.name} · ${steps}`, steps].find((t) => from + options.measure(t) + 4 <= room)
    if (text === undefined) continue
    namedTo.set(agent.lane, from + options.measure(text))
    laneLabels.push({ id: agent.id, text, x: from, y: agent.lane < 0 ? y - 7 : y + 15 })
  }
  const laneNote = layout.lanesAtPeak > LANES_SHOWN ? `${String(layout.lanesAtPeak)} lanes on one side at peak; lanes past ${String(LANES_SHOWN)} are drawn faint on the outer lane` : null

  const xOfTime = (t: number): number => x(uOf(layout.axis, t))
  const crosses = joined(layout.data.failures ?? [], xOfTime, left, right)
  const failures = crosses.map((m, i): FailureMark => {
    const labelX = m.x + 6
    const room = (crosses[i + 1]?.x ?? size.width) - 6
    return { ...m, labelX: m.count > 1 && labelX + options.measure(String(m.count)) <= room ? labelX : null }
  })
  let limitEnd = Number.NEGATIVE_INFINITY
  const limitStops = joined(layout.data.limitStops ?? [], xOfTime, left, right).map((m): LimitMark => {
    const text = m.count === 1 ? 'limit stop' : `${String(m.count)} limit stops`
    const w = options.measure(text)
    const lx = m.x + 5 + w > size.width - 2 ? m.x - 5 - w : m.x + 5
    if (lx < limitEnd + LABEL_GAP_PX) return { ...m, label: null }
    limitEnd = lx + w
    return { ...m, label: { text, x: lx, y: LIMIT_TEXT_PX } }
  })

  const dots: DotMark[] = []
  const steps = layout.data.steps
  for (let i = 0; i < steps.length; i += 1) {
    const dx = x(layout.stepU[i] ?? 0)
    if (dx < left - DOT_OVERDRAW_PX || dx > right + DOT_OVERDRAW_PX) continue
    const agent = steps[i]?.agent ?? null
    const y = agent === null ? y0 : yOfAgent.get(agent)
    if (y === undefined) continue
    dots.push({ index: i, x: dx, y, r: dotRadius(steps[i]?.tokens ?? null, mode, view) })
  }

  return {
    width: size.width,
    height: size.height,
    left,
    plotWidth,
    y0,
    axisY,
    segments,
    axisSegments,
    dots,
    waits,
    breaks,
    waitsInBreaks,
    labels: kept,
    ticks: ticksOf(layout, view, left, options.measure, options.timeZone),
    lanes,
    spawns,
    laneLabels,
    laneNote,
    glyphs,
    failures,
    limitStops,
    pxPerSubAgent,
  }
}

/** The hour whose mark is under (x, y), by its start. */
export function glyphAt(frame: RiverFrame, x: number, y: number): number | null {
  const hit = frame.glyphs.find((g) => Math.abs(g.x - x) <= GLYPH_REACH_PX && Math.abs(g.y - y) <= GLYPH_REACH_PX)
  return hit?.bucket ?? null
}

/** The pointer reaches a dot within its radius plus this, and never less than `HIT_MIN_PX`. */
const HIT_PAD_PX = 3
const WAIT_REACH_PX = 10
const HIT_MIN_PX = 6
const HIT_MAX_PX = 7 * 1.6 + HIT_PAD_PX

/** The dot under (x, y): the nearest within its reach, or null. Dots come sorted by x. */
export function dotAt(frame: RiverFrame, px: number, py: number): DotMark | null {
  const dots = frame.dots
  let lo = 0
  let hi = dots.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if ((dots[mid]?.x ?? 0) < px - HIT_MAX_PX) lo = mid + 1
    else hi = mid
  }
  let best: DotMark | null = null
  let bestD = Number.POSITIVE_INFINITY
  for (let i = lo; i < dots.length; i += 1) {
    const d = dots[i]
    if (d === undefined || d.x > px + HIT_MAX_PX) break
    const dist = Math.hypot(d.x - px, d.y - py)
    // At equal distance the later dot wins: it is drawn on top.
    if (dist < Math.max(HIT_MIN_PX, d.r + HIT_PAD_PX) && dist <= bestD) {
      best = d
      bestD = dist
    }
  }
  return best
}

/** The wait whose gap, or whose break, is under (x, y), by id. */
export function waitAt(frame: RiverFrame, x: number, y: number): string | null {
  if (Math.abs(y - frame.y0) > WAIT_REACH_PX) return null
  const gap = frame.waits.find((w) => x >= w.x0 - 1 && x <= w.x1 + 1)
  if (gap !== undefined) return gap.id
  const broken = frame.breaks.find((b) => b.wait && x >= b.stream.x0 && x <= b.stream.x1)
  return broken?.waits[0] ?? null
}

/** The view, panned the least that puts `u` inside it with `margin` of the span to spare; the same view when it already is. */
export function viewShowing(view: ViewSpan, u: number, margin = 0.05): ViewSpan {
  const span = view.endU - view.startU
  const pad = span * margin
  if (u >= view.startU + pad && u <= view.endU - pad) return view
  const startU = u < view.startU + pad ? u - pad : u + pad - span
  const s = Math.max(0, Math.min(1 - span, startU))
  return { startU: s, endU: s + span }
}
