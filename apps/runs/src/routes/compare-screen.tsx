import { instant, projectId } from 'agent-logs'
import { useEffect, useMemo, useState } from 'react'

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

export function CompareScreen({ client, route, navigate, onProject }: CompareProps) {
  const [defaults] = useState(() => paired(trailing(7)))
  const periods = route.periods ?? defaults
  const scope = route.projectId ? projectId(route.projectId) : 'all'
  const [dates, setDates] = useState<ReturnType<typeof bounds>>({})
  const [view, setView] = useState<CompareView | null>(null)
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
        scope, ...periods, filters: [], hiddenSourceLabels: [],
        asOf: instant(Date.now()), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }, { signal }).then(reply => {
        if (signal.aborted) return
        setView(reply.ok ? reply.value : null)
        onProject(reply.ok ? reply.value.scopeProject : null)
        setError(reply.ok ? null : reply.error.kind === 'invalid-request' ? reply.error.why : 'Comparison unavailable (' + reply.error.kind + ').')
      })
    }
    setView(null)
    setError(null)
    refresh()
    const stop = client.subscribe(event => {
      if (event.kind === 'scan-finished' || event.kind === 'sources-changed' || event.kind === 'index-changed') refresh()
    })
    return () => {
      pending?.abort()
      stop()
    }
  }, [client, scope, periods, onProject])

  const modelColors = useMemo(() => compareModelColors(view), [view])
  const name = view?.scopeProject?.name ?? (scope === 'all' ? 'All projects' : 'Project')
  const showYear = new Date(periods.periodA.start).getFullYear() !== new Date(periods.periodB.start).getFullYear()
  const a = dateLabel(periods.periodA, showYear)
  const b = dateLabel(periods.periodB, showYear)
  const problem = client ? error : 'Open the desktop app to read runs.'
  return (
    <section className="min-h-full space-y-5 bg-rx-field p-5" data-testid="screen-compare">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-h1 break-words">{name} · {a} vs {b}</h1>
        <ComparePicker {...periods} {...dates} loading={!view && !problem}
          emptyA={view?.summaryA.runCount === 0} emptyB={view?.summaryB.runCount === 0}
          onPeriodsChange={(next) => { navigate({ ...route, periods: next }) }} />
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
  )
}
