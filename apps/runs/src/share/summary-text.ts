// The shared data as a person reads it, and as it is sent. Every field of the format has a line
// or a column here: `satisfies Record<keyof ...>` fails the type check when the format gains one
// that this does not show.

import type { SharedCost, SharedLane, SharedSpan, SharedStep, SharedTokens, ShareSummary } from 'run-share'

import { RUNNER_TEXT } from '@/components/RecordHeader'
import { countText, durationText } from '@/lib/time-format'
import { dollarsText } from '@/lib/usage-format'

export interface FieldSection {
  readonly heading: string
  /** The column names, for a list. */
  readonly head: string | null
  readonly lines: readonly string[]
}

const laneText = (lane: number): string => (lane === 0 ? 'main agent' : `sub-agent ${String(lane)}`)
const lengthText = (ms: number | null): string => (ms === null ? 'not recorded' : ms < 9_950 ? `${(ms / 1000).toFixed(1)}s` : durationText(ms))
const momentText = (at: number): string => new Date(at).toISOString().replace('T', ' ').replace('Z', ' UTC')

function costText(cost: SharedCost): string {
  const asOf = 'pricesAsOf' in cost && cost.pricesAsOf !== null ? `, prices read ${cost.pricesAsOf}` : ''
  if (cost.kind === 'priced') return `Est. ${dollarsText(cost.dollars)}${asOf}`
  if (cost.kind === 'partial') return `Est. ${dollarsText(cost.dollars)}+ (${String(cost.unpriced)} unpriced)${asOf}`
  return `Est. — (${cost.kind})${asOf}`
}

const tokensText = (tokens: SharedTokens): string =>
  tokens.kind === 'unmeasured'
    ? 'not in the log'
    : `${countText(tokens.input)} in, ${countText(tokens.output)} out, ${countText(tokens.cacheRead)} cache read, ${countText(tokens.cacheWrite)} cache write`

interface Column<T> {
  readonly head: string
  readonly right?: true
  readonly text: (item: T) => string
}

/** Rows of text in columns as wide as their widest cell. `below` goes on a line of its own under each row. */
function table<T>(items: readonly T[], columns: readonly Column<T>[], below: Column<T> | null): Pick<FieldSection, 'head' | 'lines'> {
  const cells = items.map((item, i) => [String(i + 1), ...columns.map((c) => c.text(item))])
  const heads = ['#', ...columns.map((c) => c.head)]
  const widths = heads.map((head, i) => cells.reduce((most, row) => Math.max(most, row[i]?.length ?? 0), head.length))
  const line = (row: readonly string[]): string =>
    row.map((cell, i) => (i === 0 || columns[i - 1]?.right === true ? cell.padStart(widths[i] ?? 0) : cell.padEnd(widths[i] ?? 0))).join('   ').trimEnd()
  const under = (text: string): string => `\n${' '.repeat((widths[0] ?? 0) + 3)}${text}`
  return {
    head: line(heads) + (below === null ? '' : under(below.head)),
    lines: cells.map((row, i) => { const item = items[i]; return line(row) + (below === null || item === undefined ? '' : under(below.text(item))) }),
  }
}

const SPAN = {
  at: { head: 'starts at', right: true, text: (s) => lengthText(s.at) },
  ms: { head: 'lasts', right: true, text: (s) => lengthText(s.ms) },
} satisfies Record<keyof SharedSpan, Column<SharedSpan>>

const STEP = {
  tool: { head: 'tool', text: (s) => s.tool },
  category: { head: 'kind', text: (s) => s.category },
  lane: { head: 'by', text: (s) => laneText(s.lane) },
  at: { head: 'starts at', right: true, text: (s) => lengthText(s.at) },
  ms: { head: 'took', right: true, text: (s) => lengthText(s.ms) },
  failed: { head: 'failed', text: (s) => (s.failed ? 'yes' : 'no') },
} satisfies Record<keyof SharedStep, Column<SharedStep>>

const LANE = {
  at: { head: 'starts at', right: true, text: (l) => lengthText(l.at) },
  ms: { head: 'ran for', right: true, text: (l) => lengthText(l.ms) },
  cost: { head: 'cost', text: (l) => costText(l.cost) },
  tokens: { head: 'tokens', text: (l) => tokensText(l.tokens) },
} satisfies Record<keyof SharedLane, Column<SharedLane>>

export function fieldSections(summary: ShareSummary): readonly FieldSection[] {
  const { steps, lanes, waits, idleGaps, ...run } = summary
  const { tokens: laneTokens, ...laneColumns } = LANE
  const facts = {
    runner: ['Agent', RUNNER_TEXT[run.runner]],
    models: ['Models', run.models.join(', ') || 'none in the log'],
    startedAt: ['Started', momentText(run.startedAt)],
    wallMs: ['Start to end', durationText(run.wallMs)],
    activeMs: ['Active', durationText(run.activeMs)],
    cost: ['Cost', costText(run.cost)],
    tokens: ['Tokens', tokensText(run.tokens)],
    version: ['Data format', `version ${String(run.version)}`],
  } satisfies Record<keyof typeof run, readonly [string, string]>
  const list = <T>(name: string, items: readonly T[], columns: readonly Column<T>[], below: Column<T> | null = null): FieldSection => ({
    heading: `${name} (${countText(items.length)})`,
    ...(items.length === 0 ? { head: null, lines: ['none'] } : table(items, columns, below)),
  })
  return [
    { heading: 'The run', head: null, lines: Object.values(facts).map(([name, value]) => `${name.padEnd(14)}${value}`) },
    // One line would run past the edge of the preview.
    list('Sub-agents', lanes, Object.values(laneColumns), laneTokens),
    list('Steps', steps, Object.values(STEP)),
    list('Waits for a person', waits, Object.values(SPAN)),
    list('Idle time', idleGaps, Object.values(SPAN)),
  ]
}

/** The body cut into lines after each list item. Joined with nothing between, they are the body. */
export const bodyLines = (body: string): readonly string[] => body.split(/(?<=\},)/)

/** `12.4 KB`: bytes as they are sent, in UTF-8. */
export function sizeText(body: string): string {
  const bytes = new TextEncoder().encode(body).length
  if (bytes < 1000) return `${String(bytes)} bytes`
  return bytes < 999_950 ? `${(bytes / 1000).toFixed(1)} KB` : `${(bytes / 1e6).toFixed(1)} MB`
}
