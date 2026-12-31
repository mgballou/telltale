import { NO_RUNS_TEXT } from '@/components/filter-bar'
import { swatchColorOf } from '@/components/legend-rail'
import { StackedBar } from '@/components/stacked-bar'
import type { StatCellProps } from '@/components/StatCell'
import { StatStrip } from '@/components/StatStrip'
import { countText, durationText } from '@/lib/time-format'
import { costText, tokensExact, tokensShort } from '@/lib/usage-format'
import type { ProjectView } from '../reader/api'
import { ProjectCosts } from './cost-panel'
import { RunsTable } from './runs-table'
import type { RunsTableProps } from './runs-table'

/** Runs that the hidden sources or filters leave out are not the same as no runs in range. */
export const emptyRunsText = ({ runs }: ProjectView): string => (runs.length > 0 ? NO_RUNS_TEXT : 'No runs in range')

function caption({ window, range }: ProjectView): string {
  const first = new Date(window.start)
  const last = new Date(window.end - 1)
  const date = (day: Date, year: boolean): string => day.toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', ...(year ? { year: 'numeric' } : {}),
  })
  return `${date(first, first.getFullYear() !== last.getFullYear())} to ${date(last, true)} (${range === 'all' ? 'All' : range})`
}

function cells(view: ProjectView | null): StatCellProps[] {
  if (view === null) return ['EST.', 'RUNS', 'WALL', 'ACTIVE', 'TOKENS'].map((label) => ({ label, value: '—' }))
  const t = view.totals
  const estimate = t.costEstimate
  const cost = costText(estimate)
  return [
    {
      label: 'EST.', value: cost.value, emphasize: true,
      status: cost.kind === 'priced' ? 'ok' : 'unmeasured',
      ...(cost.note === null ? {} : { unavailableReason: cost.note }),
      ...(estimate.kind === 'unpriced' && cost.kind === 'none' ? { inlineNote: 'unpriced' } : {}),
      ...(estimate.kind === 'priced' || estimate.why === cost.note ? {} : { secondary: estimate.why }),
    },
    { label: 'RUNS', value: countText(t.runCount) },
    { label: 'WALL', value: durationText(t.wallDuration) },
    { label: 'ACTIVE', value: durationText(t.activeDuration) },
    t.runCount > 0 && t.tokensTotal === 0 && t.costEstimate.kind === 'unmeasured'
      ? { label: 'TOKENS', value: '—', status: 'unmeasured', unavailableReason: 'unmeasured', secondary: t.costEstimate.why }
      : { label: 'TOKENS', value: tokensShort(t.tokensTotal), secondary: tokensExact(t.tokensTotal) },
  ]
}

export function TotalsTab({ view, runs }: { readonly view: ProjectView | null; readonly runs: Omit<RunsTableProps, 'view'> }) {
  const models = view?.byModel.map(({ family, runCount, sharePercent }) => ({
    id: family, value: runCount, sharePercent, label: `${family} ${String(runCount)}`, color: swatchColorOf(family),
  })) ?? []
  const tools = view?.byTool.map(({ category, count, sharePercent }) => ({
    id: category, value: count, sharePercent, label: `${category} ${String(sharePercent)}%`, color: `var(--rx-tool-${category.toLowerCase()}, var(--rx-tool-other))`,
  })) ?? []
  return (
    <div className="flex flex-1 flex-col space-y-5 pt-4 [&>*]:shrink-0">
      <p data-testid="project-range" className="mb-3 font-mono text-data text-rx-dim">{view === null ? 'Loading…' : caption(view)}</p>
      <div className="[&_[data-testid=stat-cell]]:min-w-0 [&_[data-testid=stat-cell]]:bg-rx-panel [&_[data-testid=stat-cell]]:px-2">
        <StatStrip layout="joined" loading={view === null} items={cells(view)} />
      </div>
      {view === null ? null : <ProjectCosts view={view} onOpenRun={runs.onOpenRun} />}
      <StackedBar title="BY MODEL" segments={models} loading={view === null} emptyMessage={view === null ? '' : emptyRunsText(view)} />
      <StackedBar title="BY TOOL" segments={tools} loading={view === null} emptyMessage="No steps recorded" />
      <RunsTable view={view} {...runs} />
    </div>
  )
}
