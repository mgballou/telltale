// `MODEL MIX` and `TOOL MIX`: one bar per period, the baseline above, with the same models or tools
// in the same order in both, so a share that grew sits over the one it grew from.

import { TOOL_CATEGORIES } from 'agent-logs'
import { useId } from 'react'

import { swatchColorOf } from '@/components/legend-rail'
import { StackedBar } from '@/components/stacked-bar'
import type { StackedBarSegment } from '@/components/stacked-bar'

import type { CompareView, ModelShare, ToolShare } from '../reader/api'

/** Every model family of the two periods, most runs across both first. */
export function familiesOf({ modelMixA, modelMixB }: Pick<CompareView, 'modelMixA' | 'modelMixB'>): string[] {
  const runs = new Map<string, number>()
  for (const { family, runCount } of [...modelMixA, ...modelMixB]) runs.set(family, (runs.get(family) ?? 0) + runCount)
  return [...runs].sort(([a, m], [b, n]) => n - m || (a < b ? -1 : 1)).map(([family]) => family)
}

// The share alone: the key names the colors, and a long model name would cut the figure short.
const modelSegments = (mix: readonly ModelShare[], families: readonly string[]): StackedBarSegment[] =>
  families.flatMap((family) => mix.filter((m) => m.family === family)).map(({ family, runCount, sharePercent }) => ({
    id: family, value: runCount, sharePercent, label: `${String(sharePercent)}%`, color: swatchColorOf(family),
  }))

const toolSegments = (mix: readonly ToolShare[]): StackedBarSegment[] =>
  TOOL_CATEGORIES.flatMap((category) => mix.filter((t) => t.category === category)).map(({ category, count, sharePercent }) => ({
    id: category, value: count, sharePercent, label: `${category} ${String(sharePercent)}%`, color: `var(--rx-tool-${category.toLowerCase()})`,
  }))

export interface MixPanelProps {
  readonly kind: 'model' | 'tool'
  readonly labels: readonly [string, string]
  /** Null while the comparison loads. */
  readonly view: CompareView | null
}

export function MixPanel({ kind, labels, view }: MixPanelProps) {
  const titleId = useId()
  const families = view === null ? [] : familiesOf(view)
  const [a, b] = view === null ? [[], []]
    : kind === 'model' ? [modelSegments(view.modelMixA, families), modelSegments(view.modelMixB, families)]
      : [toolSegments(view.toolMixA), toolSegments(view.toolMixB)]
  const bar = { loading: view === null, emptyMessage: kind === 'model' ? 'No runs in this period' : 'No steps recorded' }
  return (
    <section aria-labelledby={titleId} className="space-y-2 rounded-md border border-rx-border bg-rx-panel p-3">
      <h2 id={titleId} className="mb-2 font-mono text-micro text-rx-dim">{kind === 'model' ? 'MODEL MIX' : 'TOOL MIX'}</h2>
      <StackedBar rowLabel={labels[0]} segments={a} {...bar} />
      <StackedBar rowLabel={labels[1]} segments={b} {...bar} />
    </section>
  )
}
