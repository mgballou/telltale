import { instant, projectId } from 'agent-logs'
import type { Project } from 'agent-logs'
import { useEffect, useMemo, useState } from 'react'
import type { ReactNode, RefObject } from 'react'

import type { Narrowing } from '@/components/filter-bar'
import { failureText } from '@/lib/error-text'
import { searchKeys } from '@/lib/platform'

import { GalaxyField } from '../galaxy/galaxy-field'
import type { ViewMeta } from '../galaxy/galaxy-scene'
import { useRunTooltip } from '../galaxy/run-tooltip'
import { Drawer } from '../project/drawer'
import type { DrawerTab } from '../project/drawer'
import type { GoalsPlace } from '../project/goals-tab'
import type { RunsTablePlace } from '../project/runs-table'
import { emptyRunsText } from '../project/totals-tab'
import type { ProjectView, ProjectViewRequest, ReaderClient, TimeRangeKey } from '../reader/api'
import type { Navigate } from './index'

interface ProjectProps {
  readonly client: ReaderClient | null
  readonly id: string
  readonly range: TimeRangeKey
  /** The Index's hidden sources and search filters. */
  readonly narrowing: Narrowing
  /** The line that says so, over the whole screen. */
  readonly filterBar: ReactNode
  readonly navigate: Navigate
  readonly onProject: (project: Project | null) => void
  /** The runs table's sort and scroll, which outlive this screen while a run is open. */
  readonly runsPlace: RefObject<RunsTablePlace | null>
  /** The same for the list of goals, and for the tab they are on. */
  readonly goalsPlace: RefObject<GoalsPlace | null>
  readonly tabPlace: RefObject<DrawerTab>
  /** The run the arrow keys are on, or the one last opened here. */
  readonly cursor: RefObject<{ readonly projectId: string; readonly runId: string } | null>
}

interface Shown {
  readonly client: ReaderClient
  readonly request: ProjectViewRequest
  readonly narrowing: Narrowing
  readonly view: ProjectView
  readonly meta: ViewMeta
}

export function ProjectScreen({ client, id, range, narrowing, filterBar, navigate, onProject, runsPlace, goalsPlace, tabPlace, cursor }: ProjectProps) {
  const [shown, setShown] = useState<Shown | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [bucketRuns, setBucketRuns] = useState<ReadonlySet<string> | null>(null)
  const [hoveredRunId, setHoveredRunId] = useState<string | null>(null)
  const { onHoverRun, tooltip } = useRunTooltip()
  const openRun = (runId: string): void => {
    cursor.current = { projectId: id, runId }
    navigate({ screen: 'record', runId, returnProjectId: id })
  }

  useEffect(() => {
    if (client === null) {
      setError('The reader is not running.')
      return
    }
    let project
    try {
      project = projectId(id)
    } catch {
      setError('Project not found.')
      return
    }
    const scope = { projectId: project, range, ...narrowing, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
    let pending: AbortController | undefined
    function refresh(reader: ReaderClient): void {
      pending?.abort()
      pending = new AbortController()
      const { signal } = pending
      const request = { ...scope, asOf: instant(Date.now()) }
      void reader.getProjectView(request, { signal }).then((reply) => {
        if (signal.aborted) return
        if (!reply.ok) {
          setError(reply.error.kind === 'not-found' ? 'Project not found.' : failureText('This project did not open.', 'Go back to all projects and open it again.', reply.error))
          onProject(null)
          return
        }
        setError(null)
        setShown({ client: reader, request, narrowing, view: reply.value, meta: { range, indexVersion: reply.meta.indexVersion, scanning: reply.meta.scanning } })
        onProject(reply.value.project)
      })
    }
    refresh(client)
    const stop = client.subscribe((event) => {
      if (event.kind === 'index-changed') refresh(client)
    })
    return () => {
      pending?.abort()
      stop()
    }
  }, [client, id, range, narrowing, onProject])

  const current = shown?.client === client && shown.request.range === range && shown.narrowing === narrowing ? shown : null
  const view = current?.view ?? null
  useEffect(() => {
    if (view === null) return
    const { range, window, totals, byModel, byTool } = view
    performance.clearMarks('runs:project-page')
    performance.mark('runs:project-page', { detail: { range, window, totals, byModel, byTool } })
  }, [view])
  const galaxy = useMemo(() => view === null ? null : {
    projectGalaxies: [{ project: view.project, runs: view.runs, totalRuns: view.runs.length, visibleRuns: view.totals.runCount }],
  }, [view])

  return (
    <div data-testid="screen-project" className="flex h-full flex-col bg-rx-field">
      {filterBar}
      <div className="flex min-h-0 flex-1">
        {error !== null ? (
          <div className="p-5 text-body">
            <p role="alert" className="text-bad">{error}</p>
            <a className="underline" href="#/">Back to all projects</a>
          </div>
        ) : (
          <>
            <div className="min-w-0 flex-1">
              <GalaxyField
                mode="project"
                view={galaxy}
                meta={shown?.meta ?? { range, indexVersion: 0, scanning: false }}
                fitKey={range}
                ariaLabel={`${view?.project.name ?? 'Project'} · ${String(view?.totals.runCount ?? 0)} runs · ${searchKeys()} to search`}
                matched={bucketRuns}
                hoveredRunId={hoveredRunId}
                onHoverRun={onHoverRun}
                onClickRun={(row) => {
                  openRun(row.runId)
                }}
                startAt={cursor.current?.projectId === id ? cursor.current.runId : null}
                onCursor={(runId) => {
                  cursor.current = { projectId: id, runId }
                }}
              >
                {view === null || view.totals.runCount === 0 ? (
                  <p className="pointer-events-none absolute inset-0 grid place-items-center font-mono text-data text-rx-dim">
                    <span className="bg-rx-field px-2">{view === null ? 'Loading…' : emptyRunsText(view)}</span>
                  </p>
                ) : null}
              </GalaxyField>
            </div>
            <Drawer
              view={view}
              onCompare={() => {
                navigate({ screen: 'compare', projectId: id })
              }}
              runs={{ place: runsPlace, narrowing, onHoverRun: setHoveredRunId, onOpenRun: openRun }}
              goals={{
                client,
                scope: current?.request ?? null,
                narrowing,
                place: goalsPlace,
                onOpenGoal: ({ runId, goal }) => {
                  navigate({ screen: 'delivery', runId, returnProjectId: id, fromList: true, ...(goal !== null && { goal }) })
                },
              }}
              tabPlace={tabPlace}
              trends={{ client, scope: current?.request ?? null, onBucketRuns: setBucketRuns }}
            />
            {tooltip}
          </>
        )}
      </div>
    </div>
  )
}
