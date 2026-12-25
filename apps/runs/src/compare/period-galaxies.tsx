// Two still galaxies, the baseline's runs and the runs under study, with one model key between them.
//
// Both cards draw the same projects at the same places and sizes, so their cameras come out the
// same: a dot of one size means the same tokens on either side. One project is sized to its busier
// period, or a week of a long project would be a few specks in a wide ring. Across projects each
// keeps its place and size from the Index.

import { galaxyRadius } from 'agent-logs'
import { useMemo } from 'react'

import { ColorLegend } from '@/components/primitives/color-legend'

import { GalaxyField } from '../galaxy/galaxy-field'
import type { FieldView, GalaxyRow } from '../galaxy/layout'
import { useRunTooltip } from '../galaxy/run-tooltip'
import type { CompareRow, CompareView } from '../reader/api'
import { compareColorOf, familiesOf } from './model-colors'

/** A period's row has no tokens-missing flag; without usage, its cost carries the reason. */
function rowOf(run: CompareRow): GalaxyRow {
  const { costEstimate, tokensTotal } = run
  return costEstimate.kind === 'unmeasured' && tokensTotal === 0
    ? { ...run, unmeasuredTokens: { kind: 'unmeasured', why: costEstimate.why } } : run
}

function fieldOf(view: CompareView, runs: readonly CompareRow[], modelColors: ReadonlyMap<string, string>): FieldView {
  const busier = Math.max(1, view.summaryA.runCount, view.summaryB.runCount)
  return {
    modelColors,
    projectGalaxies: view.projects.map((project) => {
      const own = runs.filter((run) => run.projectId === project.id).map((run) => ({ row: rowOf(run), visible: true }))
      return {
        project: view.scopeProject === null ? project : { ...project, galaxyRadius: galaxyRadius(busier) },
        visibleRuns: own.length, totalRuns: own.length, runs: own,
      }
    }),
  }
}

interface CardProps {
  readonly label: string
  readonly focused: boolean
  readonly field: FieldView | null
  /** Null while the comparison loads. */
  readonly runCount: number | null
}

function PeriodCard({ label, focused, field, runCount }: CardProps) {
  const { onHoverRun, tooltip } = useRunTooltip()
  const title = runCount === null ? label : `${label} · ${runCount.toLocaleString('en-US')} ${runCount === 1 ? 'run' : 'runs'}`
  const prompt = runCount === null ? 'Loading…' : runCount === 0 ? 'No runs in this period' : null
  return (
    <section aria-label={title} className="flex h-[300px] min-w-0 flex-col overflow-hidden rounded-md border border-rx-border bg-rx-field">
      <h2 className="m-0 px-3 pt-2 font-mono text-data font-normal text-rx-fg">{title}</h2>
      <div className="min-h-0 flex-1">
        <GalaxyField mode="compareSnapshot" focused={focused} view={field} meta={null} fitKey="" ariaLabel={`Runs of ${title}`} onHoverRun={onHoverRun}>
          {prompt !== null && (
            <p className="pointer-events-none absolute inset-0 m-0 grid place-items-center font-mono text-data text-rx-dim">{prompt}</p>
          )}
        </GalaxyField>
      </div>
      {tooltip}
    </section>
  )
}

export interface PeriodGalaxiesRowProps {
  readonly labels: readonly [string, string]
  /** One project, not all of them. */
  readonly focused: boolean
  readonly view: CompareView | null
  readonly modelColors: ReadonlyMap<string, string>
}

export function PeriodGalaxiesRow({ labels: [a, b], focused, view, modelColors }: PeriodGalaxiesRowProps) {
  const [fieldA, fieldB] = useMemo(() => view === null ? [null, null] : [fieldOf(view, view.periodARuns, modelColors), fieldOf(view, view.periodBRuns, modelColors)], [view, modelColors])
  const legend = view === null ? [] : familiesOf(view).map((family) => ({ id: family, label: family, color: compareColorOf(family, modelColors) }))
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3">
      <PeriodCard label={a} focused={focused} field={fieldA} runCount={view?.summaryA.runCount ?? null} />
      <div><ColorLegend items={legend} ariaLabel="Models" className="max-w-[160px] flex-col items-start" /></div>
      <PeriodCard label={b} focused={focused} field={fieldB} runCount={view?.summaryB.runCount ?? null} />
    </div>
  )
}
