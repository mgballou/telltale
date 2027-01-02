import { knownDollars, promptTokensOf } from 'agent-logs'
import type { UsageMeasurement } from 'agent-logs'

import { CostMix, costRow, CostRows } from '@/components/cost-breakdown'

import type { CostlyStep, RecordCosts, RecordView } from '../reader/api'

const tokens = (usage: UsageMeasurement): number | Extract<UsageMeasurement, { kind: 'unmeasured' }> =>
  usage.kind === 'measured' ? promptTokensOf(usage.tokens) + usage.tokens.outputTokens : usage

export function RecordCostPanel({ view, costs, onSelect }: {
  readonly view: RecordView
  readonly costs: RecordCosts
  readonly onSelect: (step: CostlyStep) => void
}) {
  const root = view.run.rootSession
  const unmatched = view.run.subAgentCount - view.subAgents.length
  const threads = [
    { id: 'main', label: 'Main thread', tokens: tokens(root.ownTokens), ...costRow(root.ownCostEstimate) },
    ...view.subAgents.map((agent, i) => ({
      id: agent.id,
      label: `Sub-agent ${String(i + 1)}${agent.agentType === null ? '' : ` · ${agent.agentType}`}`,
      tokens: tokens(agent.tokens),
      ...costRow(agent.costEstimate),
    })).sort((a, b) => (b.dollars ?? -1) - (a.dollars ?? -1)),
  ]
  const steps = costs.steps.map((step) => ({
    id: step.id,
    label: `Step ${String(step.sequenceIndex)} · ${step.rawToolName}`,
    tokens: tokens(step.tokens),
    ...costRow(step.cost),
    onSelect: () => { onSelect(step) },
  }))
  const other = [
    ...(costs.otherSteps === undefined ? [] : [{ id: 'other', label: 'Other steps', ...costs.otherSteps }]),
    ...(costs.withoutSteps === undefined ? [] : [{ id: 'no-step', label: 'Calls without steps', ...costs.withoutSteps }]),
  ]
  const total = view.statsStrip.costEstimate
  const stepCosts = (
    <CostRows title="Costliest steps" rows={[
      ...steps,
      ...other.map((row) => ({ id: row.id, label: row.label, tokens: tokens(row.tokens), ...costRow(row.cost) })),
    ]} description="Each API call’s cost is split equally among the tool steps it produced." />
  )
  return (
    <section aria-label="Cost breakdown" className="@container h-full space-y-3 overflow-auto p-3" tabIndex={0}>
      <CostMix breakdown={costs.breakdown} total={total} drilldown={stepCosts} />
      <details open={threads.length <= 5}>
        <summary className="cursor-pointer font-mono text-data text-rx-dim">Thread costs ({threads.length})</summary>
        <div className="mt-2">
          <CostRows title="Cost by thread" total={knownDollars(total)} rows={threads} />
          {unmatched > 0 ? <p className="pt-1 text-data text-rx-dim">{unmatched} agent {unmatched === 1 ? 'spawn has' : 'spawns have'} no matching log.</p> : null}
        </div>
      </details>
    </section>
  )
}
