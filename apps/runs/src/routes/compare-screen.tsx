import { instant, projectId } from 'agent-logs'
import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'

import type { Narrowing } from '@/components/filter-bar'
import { Button } from '@/components/primitives/button'

import { ComparePicker } from '../compare/compare-picker'
import { CompareTable } from '../compare/compare-table'
import { dateLabel, paired, trailing } from '../compare/dates'
import { MixPanel } from '../compare/mix-panel'
import { compareModelColors } from '../compare/model-colors'
import { PeriodGalaxiesRow } from '../compare/period-galaxies'
import type { CompareView, ReaderClient, SourcesView } from '../reader/api'
import type { Navigate, Route } from './index'

interface CompareProps {
  readonly client: ReaderClient | null
  readonly route: Extract<Route, { screen: 'compare' }>
  /** The Index's hidden sources and search filters. */
  readonly narrowing: Narrowing
  /** The line that says so; it stays in sight while the figures scroll. */
  readonly filterBar: ReactNode
  readonly navigate: Navigate
  readonly onProject: (project: CompareView['scopeProject']) => void
}

function bounds(sources: SourcesView['sources']) {
  const starts = sources.flatMap(s => s.minStartedAt ?? [])
  const ends = sources.flatMap(s => s.maxEndedAt ?? [])
  return {
    ...(starts.length && { minDate: instant(Math.min(...starts)) }),
    ...(ends.length && { maxDate: instant(Math.max(...ends)) }),
  }
}

export function CompareScreen({ client, route, narrowing, filterBar, navigate, onProject }: CompareProps) {
  const [defaults] = useState(() => paired(trailing(7)))
  const periods = route.periods ?? defaults
  const scope = route.projectId ? projectId(route.projectId) : 'all'
  const [dates, setDates] = useState<ReturnType<typeof bounds>>({})
  const [shown, setShown] = useState<{ readonly view: CompareView; readonly narrowing: Narrowing } | null>(null)
  // A reply shows only under the filters that asked for it, so the line never disagrees with a figure.
  const view = shown?.narrowing === narrowing ? shown.view : null
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!client) return
    let pending: AbortController | undefined
    const refresh = (): void => {
      pending?.abort()
      pending = new AbortController()
      const { signal } = pending
      void client.getSourcesView({}, { signal }).then(reply => {
        if (!signal.aborted && reply.ok) setDates(bounds(reply.value.sources))
      })
      void client.getCompareView({
        scope, ...periods, ...narrowing,
        asOf: instant(Date.now()), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }, { signal }).then(reply => {
        if (signal.aborted) return
        setShown(reply.ok ? { view: reply.value, narrowing } : null)
        onProject(reply.ok ? reply.value.scopeProject : null)
        setError(reply.ok ? null : reply.error.kind === 'invalid-request' ? reply.error.why : 'Comparison unavailable (' + reply.error.kind + ').')
      })
    }
    setShown(null)
    setError(null)
    refresh()
    const stop = client.subscribe(event => {
      if (event.kind === 'scan-finished' || event.kind === 'sources-changed' || event.kind === 'index-changed') refresh()
    })
    return () => {
      pending?.abort()
      stop()
    }
  }, [client, scope, periods, narrowing, onProject])

  useEffect(() => {
    if (view === null) return
    performance.clearMarks('runs:compare-page')
    // Figures only: no run id, project, source label or filter value.
    performance.mark('runs:compare-page', { detail: {
      runsA: view.summaryA.runCount, runsB: view.summaryB.runCount, projects: view.projects.length,
      hiddenSources: narrowing.hiddenSourceLabels.length, filters: narrowing.filters.length,
    } })
  }, [view, narrowing])

  const modelColors = useMemo(() => compareModelColors(view), [view])
  const name = view?.scopeProject?.name ?? (scope === 'all' ? 'All projects' : 'Project')
  const showYear = new Date(periods.periodA.start).getFullYear() !== new Date(periods.periodB.start).getFullYear()
  const a = dateLabel(periods.periodA, showYear)
  const b = dateLabel(periods.periodB, showYear)
  const problem = client ? error : 'Open the desktop app to read runs.'
  return (
    <div className="min-h-full bg-rx-field" data-testid="screen-compare">
      <div className="sticky top-0 z-10">{filterBar}</div>
      <section className="space-y-5 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-h1 break-words">{name} · {a} vs {b}</h1>
          <div className="flex flex-wrap items-center gap-2">
            {scope !== 'all' && (
              <Button onClick={() => { navigate({ screen: 'compare', ...(route.periods && { periods: route.periods }) }) }}>Compare all projects</Button>
            )}
            <ComparePicker {...periods} {...dates} loading={!view && !problem}
              emptyA={view?.summaryA.runCount === 0} emptyB={view?.summaryB.runCount === 0}
              onPeriodsChange={(next) => { navigate({ ...route, periods: next }) }} />
          </div>
        </div>
        {problem === null && <PeriodGalaxiesRow labels={[a, b]} focused={scope !== 'all'} view={view} modelColors={modelColors} />}
        <CompareTable labels={[a, b]} view={view} error={problem} />
        {problem === null && (
          <>
            <MixPanel kind="model" labels={[a, b]} view={view} modelColors={modelColors} />
            <MixPanel kind="tool" labels={[a, b]} view={view} />
          </>
        )}
      </section>
    </div>
  )
}
