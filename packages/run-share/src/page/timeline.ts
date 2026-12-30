/**
 * The run as rows of marks on one time axis.
 *
 * The SVG has no `viewBox`: marks sit at percentages, so they stretch with the page while
 * the axis text keeps its size on a phone. Each kind of tool has its own row, so a mark's
 * place says what it is and its color only repeats that.
 */

import type { SharedSpan, SharedStep, ShareSummary } from '../format.js'

import { countOf, durationText, stepText } from './figures.js'
import type { Markup } from './html.js'
import { html } from './html.js'

const ROW = 26
const MARK = 14
const AXIS = 26
/** Sub-agents drawn. The table below the timeline lists every one. */
const MAX_LANES = 24
/** Past this many marks, their hover text would weigh more than the page. */
const MAX_TITLES = 1_500

/** An idle gap longer than this share of the run is folded. */
const FOLD_OVER = 0.05
/** The width of a fold, and the most that all folds take, in percent. */
const FOLD_WIDTH = 4
const FOLDS_MOST = 30

interface Fold {
  readonly from: number
  readonly to: number
}

export interface Axis {
  /** Where a moment falls, 0 to 100. */
  readonly x: (at: number) => number
  readonly folds: readonly Fold[]
}

/** Gaps clipped to the run and joined where they touch. */
function joined(gaps: readonly SharedSpan[], wallMs: number): Fold[] {
  const folds: Fold[] = []
  for (const gap of [...gaps].sort((a, b) => a.at - b.at)) {
    const from = Math.min(gap.at, wallMs)
    const to = Math.min(gap.at + gap.ms, wallMs)
    const last = folds.at(-1)
    if (last !== undefined && from <= last.to) folds[folds.length - 1] = { from: last.from, to: Math.max(last.to, to) }
    else folds.push({ from, to })
  }
  return folds
}

/** An axis that gives each long idle gap a narrow band, and the rest of the time the width. */
export function axisOf(wallMs: number, idleGaps: readonly SharedSpan[]): Axis {
  const wall = Math.max(1, wallMs)
  const folds = joined(idleGaps, wall).filter((gap) => gap.to - gap.from > wall * FOLD_OVER)
  const foldWidth = Math.min(FOLD_WIDTH, FOLDS_MOST / Math.max(1, folds.length))
  const idle = folds.reduce((sum, fold) => sum + fold.to - fold.from, 0)
  if (idle >= wall) return { x: (at) => (Math.min(at, wall) / wall) * 100, folds: [] }
  const perMs = (100 - foldWidth * folds.length) / (wall - idle)
  const x = (at: number): number => {
    const t = Math.min(at, wall)
    let past = 0
    let width = 0
    for (const fold of folds) {
      if (t <= fold.from) break
      const inside = Math.min(t, fold.to) - fold.from
      past += inside
      width += (inside / (fold.to - fold.from)) * foldWidth
    }
    return (t - past) * perMs + width
  }
  return { x, folds }
}

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const TICKS = [
  SECOND, 5 * SECOND, 15 * SECOND, 30 * SECOND, MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE,
  HOUR, 2 * HOUR, 4 * HOUR, 8 * HOUR, 12 * HOUR, DAY, 2 * DAY, 7 * DAY, 30 * DAY, 365 * DAY,
]
/** Room for `1h 20m`, in percent: on a wide page, and on a phone. */
const TICK_ROOM = 8
const PHONE_TICK_ROOM = 24

export interface Tick {
  readonly at: number
  /** False where a phone has no room for it. */
  readonly onPhone: boolean
}

/** The start, the end, and round times between them that have room and are not inside a fold. */
export function ticksOf(wallMs: number, axis: Axis): Tick[] {
  const idle = axis.folds.reduce((sum, fold) => sum + fold.to - fold.from, 0)
  const step = TICKS.find((size) => (wallMs - idle) / size <= 8) ?? 365 * DAY
  const ticks: Tick[] = [{ at: 0, onPhone: true }]
  let last = 0
  let lastOnPhone = 0
  for (let at = step; at < wallMs; at += step) {
    const x = axis.x(at)
    const folded = axis.folds.some((fold) => at > fold.from && at < fold.to)
    if (folded || x - last < TICK_ROOM || x > 100 - TICK_ROOM) continue
    const onPhone = x - lastOnPhone >= PHONE_TICK_ROOM && x <= 100 - PHONE_TICK_ROOM * 1.25
    ticks.push({ at, onPhone })
    last = x
    if (onPhone) lastOnPhone = x
  }
  if (wallMs > 0) ticks.push({ at: wallMs, onPhone: true })
  return ticks
}

/** Drawn for a step with no length to show: an SVG draws nothing at all for a width of zero. */
const THINNEST = 0.5

const percent = (n: number): string => `${String(Math.round(n * 100) / 100)}%`

interface Row {
  readonly name: string
  readonly note: string
  /** Null for a heading: whose steps the rows below it hold. */
  readonly marks: Markup | null
}

/** The words for a tool's kind. The app's `Other` holds MCP tools and the rest. */
export const CATEGORIES = [
  ['Read', 'Read'],
  ['Command', 'Command'],
  ['Edit', 'Edit'],
  ['Web', 'Web'],
  ['Agent', 'Start agent'],
  ['Other', 'Other'],
] as const

export const laneName = (lane: number): string => (lane === 0 ? 'Main agent' : `Sub-agent ${String(lane)}`)

export function timelineOf(summary: ShareSummary): Markup {
  const { steps, lanes, waits, wallMs } = summary
  const axis = axisOf(wallMs, summary.idleGaps)
  const titled = steps.length <= MAX_TITLES

  const rect = (span: { readonly at: number; readonly ms: number | null }, row: number, title: string, height = MARK): Markup => {
    const from = axis.x(span.at)
    const width = axis.x(span.at + (span.ms ?? 0)) - from
    const y = row * ROW + (ROW - height) / 2
    return html`<rect x="${percent(from)}" y="${y}" width="${width < 0.01 ? THINNEST : percent(width)}" height="${height}" rx="1">${
      title === '' ? null : html`<title>${title}</title>`
    }</rect>`
  }
  const titleOf = (step: SharedStep): string =>
    titled ? `${step.tool}, ${stepText(step.ms)}, at ${durationText(step.at)}${step.failed ? ', failed' : ''}` : ''

  const rows: Row[] = []
  const add = (name: string, note: string, draw: (row: number) => Markup): void => {
    rows.push({ name, note, marks: draw(rows.length) })
  }
  // With one agent there is nobody to tell apart.
  const heading = (name: string): void => {
    if (lanes.length > 0) rows.push({ name, note: '', marks: null })
  }

  const main = steps.filter((step) => step.lane === 0)
  if (main.length > 0) heading(laneName(0))
  for (const [category, name] of CATEGORIES) {
    const own = main.filter((step) => step.category === category)
    if (own.length === 0) continue
    add(name, String(own.length), (row) => html`<g class="t-${category.toLowerCase()}">${own.map((s) => rect(s, row, titleOf(s)))}</g>`)
  }
  heading('Sub-agents')
  for (const [i, lane] of lanes.slice(0, MAX_LANES).entries()) {
    const own = steps.filter((step) => step.lane === i + 1)
    add(laneName(i + 1), String(own.length), (row) => html`<g class="t-lane">${rect(lane, row, `${laneName(i + 1)} ran for ${durationText(lane.ms)}`, 4)}</g><g class="t-agent">${own.map((s) => rect(s, row, titleOf(s), 10))}</g>`)
  }
  const failed = steps.filter((step) => step.failed)
  if (failed.length + waits.length > 0) heading('All agents')
  if (failed.length > 0) {
    // A failure is marked where the step ended, which is when it was known.
    const ends = failed.map((s) => ({ at: s.at + (s.ms ?? 0), ms: 0, title: titleOf(s) }))
    add('Failed', String(failed.length), (row) => html`<g class="t-failed">${ends.map((e) => rect(e, row, e.title))}</g>`)
  }
  if (waits.length > 0) {
    add('Waiting', String(waits.length), (row) => html`<g class="t-wait">${waits.map((w) => rect(w, row, `Waited ${durationText(w.ms)} for a person`))}</g>`)
  }

  const plot = rows.length * ROW
  const folds = axis.folds.map((fold) => {
    const from = axis.x(fold.from)
    return html`<rect class="fold" x="${percent(from)}" y="0" width="${percent(axis.x(fold.to) - from)}" height="${plot}"><title>Idle for ${durationText(fold.to - fold.from)}</title></rect>`
  })
  const lines = rows.map((row, i) =>
    row.marks === null ? null : html`<line class="rule" x1="0" x2="100%" y1="${i * ROW + ROW / 2}" y2="${i * ROW + ROW / 2}"/>`,
  )
  const ticks = ticksOf(wallMs, axis).map(({ at, onPhone }) => {
    const x = percent(axis.x(at))
    const anchor = at === 0 ? 'start' : at === wallMs ? 'end' : 'middle'
    return html`<g${onPhone ? null : html` class="wide"`}><line class="tick" x1="${x}" x2="${x}" y1="0" y2="${plot + 5}"/><text x="${x}" y="${plot + 20}" text-anchor="${anchor}">${durationText(at)}</text></g>`
  })

  const label = `Timeline of ${countOf(steps.length, 'step')} over ${durationText(wallMs)}. The tables below hold the same facts.`
  const idle = axis.folds.reduce((sum, fold) => sum + fold.to - fold.from, 0)
  const hidden = lanes.length - MAX_LANES
  return html`<div class="timeline">
<ul class="rows" aria-hidden="true">${rows.map(
    (row) => html`<li${row.marks === null ? html` class="whose"` : null}>${row.name}<span>${row.note}</span></li>`,
  )}</ul>
<svg role="img" aria-label="${label}" width="100%" height="${plot + AXIS}">
<defs><pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line class="hatch" x1="0" x2="0" y1="0" y2="6"/></pattern></defs>
${lines}${ticks}${folds}${rows.map((row) => row.marks)}</svg>
</div>
<p class="note">Each mark is a step, one use of a tool. It is as wide as the time it took, but never too thin to see.${
    axis.folds.length === 0 ? null : html` The hatched ${axis.folds.length === 1 ? 'band is' : 'bands are'} idle time, folded to save room: <span class="keep">${durationText(idle)}</span>.`
  }${hidden > 0 ? html` ${countOf(hidden, 'more sub-agent')} did not fit here. The table below has every one.` : null}</p>`
}
