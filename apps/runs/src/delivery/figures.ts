// The delivery totals as text. Each figure not measured in full says so and why, on the page
// and not in a tooltip. `Est. $` comes first, with tokens beside it.

import type { CostEstimate, Instant } from 'agent-logs'

import { dateSpanText, durationText } from '@/lib/time-format'
import { costLine, costText, tokensExact, tokensShort } from '@/lib/usage-format'
import type { DeliveryRun, DeliveryTotals, Figure } from '../reader/delivery-types'

export interface FigureText {
  readonly label: string
  readonly value: string
  readonly known: boolean
  readonly note: string | null
}

function figureText<T extends number>(label: string, figure: Figure<T>, text: (value: T) => string, note: string | null = null): FigureText {
  switch (figure.kind) {
    case 'measured':
      return { label, value: text(figure.value), known: true, note }
    case 'partial':
      return { label, value: `${text(figure.value)}+`, known: false, note: `${String(figure.measuredRuns)} of ${String(figure.totalRuns)} runs measured in full: ${figure.why}` }
    case 'unmeasured':
      return { label, value: 'Unknown', known: false, note: figure.why }
  }
}

function costFigure(label: string, cost: CostEstimate): FigureText {
  if (cost.kind === 'priced') return { label, value: costText(cost).value, known: true, note: null }
  const text = costText(cost)
  return text.kind === 'partial'
    ? { label, value: text.value, known: false, note: `${text.note ?? ''}: ${cost.why}` }
    : { label, value: 'Unknown', known: false, note: cost.why }
}

export function totalsText(totals: DeliveryTotals): readonly FigureText[] {
  const { costPerDelivery: each } = totals
  const runs = `${String(totals.runCount)} ${totals.runCount === 1 ? 'run' : 'runs'}, every attempt and review`
  const cost = costFigure('Est. $', totals.costEstimate)
  return [
    totals.runCount === 0 ? cost : { ...cost, note: cost.note === null ? runs : `${runs}. ${cost.note}` },
    figureText('Tokens', totals.tokens, tokensShort, totals.tokens.kind === 'measured' && totals.tokens.value >= 1000 ? tokensExact(totals.tokens.value) : null),
    each.kind === 'undefined'
      ? { label: 'Est. $ for each delivery', value: 'Undefined', known: false, note: each.why }
      : costFigure('Est. $ for each delivery', each.costEstimate),
    figureText('Retries', totals.retries, String, 'attempts after the first'),
    figureText('First to last handoff', totals.elapsed, durationText),
    figureText('Waiting since the last handoff', totals.openWait, durationText, each.kind === 'undefined' ? null : 'it shipped, so nothing is waiting'),
    figureText('Waited on you', totals.waitedOnYou, durationText, 'inside the runs'),
  ]
}

/** `Nov 10 09:01`, as the record page writes a start. */
export const startText = (at: Instant): string => dateSpanText(at, at).split('–')[0] ?? ''

/** One run's own figures: `Est. $0.02 · 450 tok`. */
export function runUsageText(found: DeliveryRun['found']): string {
  if (found.kind === 'missing') return 'Est. $ and tokens unknown'
  const { tokens, costEstimate } = found
  const count = tokens.kind === 'unmeasured' ? `tokens unknown: ${tokens.why}` : `${tokensShort(tokens.value)}${tokens.kind === 'partial' ? '+' : ''} tok`
  return `${costLine(costEstimate)} · ${count}`
}
