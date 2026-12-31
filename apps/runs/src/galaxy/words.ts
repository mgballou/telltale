// The galaxy in words: what the live region says of the project or run the keys are on, and what
// the list behind the canvas holds. One wording for both.

import { sumCostEstimates } from 'agent-logs'
import type { CostEstimate } from 'agent-logs'

import { runParts } from '@/components/primitives/tooltip'
import { costText, tokensShort } from '@/lib/usage-format'

import type { FieldGalaxy, GalaxyRow } from './layout'
import { runTooltipOf } from './run-tooltip'

const countOf = (n: number, one: string): string => `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`

/** `estimated cost $3.20`, `estimated cost $41.20 or more, 3 unpriced`, `no estimated cost, unmeasured`. */
function costWords(cost: CostEstimate): string {
  const { kind, value, note } = costText(cost)
  if (kind === 'none') return `no estimated cost, ${note ?? 'unmeasured'}`
  return kind === 'partial' ? `estimated cost ${value.replace('+', '')} or more, ${note ?? ''}` : `estimated cost ${value}`
}

/** `web-app, 412 runs, estimated cost $45.20, 4.1M tokens`; `12 of 412 runs` while a filter hides some. */
export function projectWords(galaxy: FieldGalaxy): string {
  const { project, totalRuns, visibleRuns } = galaxy
  const shown = galaxy.runs.filter((run) => run.visible).map((run) => run.row)
  const runs = visibleRuns === totalRuns ? countOf(totalRuns, 'run') : `${visibleRuns.toLocaleString('en-US')} of ${countOf(totalRuns, 'run')}`
  if (shown.length === 0) return `${project.name}, ${runs}`
  const tokens = shown.reduce((sum, row) => sum + row.tokensTotal, 0)
  return [project.name, runs, costWords(sumCostEstimates(shown.map((row) => row.costEstimate))), `${tokensShort(tokens)} tokens`].join(', ')
}

/** The run tooltip's figures and parts, without the project, which the person is already in. */
export function runWords(row: GalaxyRow): string {
  const parts = runParts(runTooltipOf(row)).filter((p) => p.part !== 'project' && p.part !== 'title')
  const tokens = row.unmeasuredTokens?.kind === 'unmeasured' ? 'tokens unmeasured' : `${tokensShort(row.tokensTotal)} tokens`
  return [row.title, costWords(row.costEstimate), tokens, ...parts.map((p) => p.text)].join(', ')
}
