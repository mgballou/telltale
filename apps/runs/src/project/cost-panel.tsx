import { knownDollars } from 'agent-logs'

import type { CostRow } from '@/components/cost-breakdown'
import { CostMix, costRow, CostRows } from '@/components/cost-breakdown'
import { UNTITLED } from '@/components/RecordHeader'

import type { ProjectView } from '../reader/api'

const START = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

export function ProjectCosts({ view, onOpenRun }: { readonly view: ProjectView; readonly onOpenRun: (runId: string) => void }) {
  if (view.costBreakdown === undefined || view.totals.runCount === 0) return null
  const visible = view.runs.filter((run) => run.visible).map((run) => run.row)
  const ranked = visible.filter((row) => (knownDollars(row.costEstimate) ?? 0) > 0)
    .sort((a, b) => (knownDollars(b.costEstimate) ?? 0) - (knownDollars(a.costEstimate) ?? 0))
    .slice(0, 5)
  const rows: CostRow[] = ranked.map((row) => ({
    id: row.runId,
    label: row.title.trim() || UNTITLED,
    detail: START.format(row.startedAt),
    tokens: row.unmeasuredTokens ?? row.tokensTotal,
    ...costRow(row.costEstimate),
    onSelect: () => { onOpenRun(row.runId) },
  }))

  return (
    <section aria-label="Cost breakdown" className="@container space-y-3">
      <h2 className="font-sans text-body font-semibold">Cost breakdown</h2>
      <CostMix
        breakdown={view.costBreakdown}
        total={view.totals.costEstimate}
        drilldown={<CostRows title="Costliest runs" rows={rows} />}
      />
    </section>
  )
}
