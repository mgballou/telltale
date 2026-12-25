import { instant, projectId } from 'agent-logs'
import type { Project } from 'agent-logs'
import { useEffect, useMemo, useState } from 'react'
import type { RefObject } from 'react'

import { GalaxyField } from '../galaxy/galaxy-field'
import type { ViewMeta } from '../galaxy/galaxy-scene'
import { useRunTooltip } from '../galaxy/run-tooltip'
import { Drawer } from '../project/drawer'
import type { RunsTablePlace } from '../project/runs-table'
import type { ProjectView, ProjectViewRequest, ReaderClient, TimeRangeKey } from '../reader/api'
import type { Navigate } from './index'

interface ProjectProps {
  readonly client: ReaderClient | null
  readonly id: string
  readonly range: TimeRangeKey
  readonly navigate: Navigate
  readonly onProject: (project: Project | null) => void
  /** The runs table's sort and scroll, which outlive this screen while a run is open. */
  readonly runsPlace: RefObject<RunsTablePlace | null>
}

interface Shown {
  readonly client: ReaderClient
  readonly request: ProjectViewRequest
  readonly view: ProjectView
  readonly meta: ViewMeta
}

export function ProjectScreen({ client, id, range, navigate, onProject, runsPlace }: ProjectProps) {
  const [shown, setShown] = useState<Shown | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [bucketRuns, setBucketRuns] = useState<ReadonlySet<string> | null>(null)
  const [hoveredRunId, setHoveredRunId] = useState<string | null>(null)
  const { onHoverRun, tooltip } = useRunTooltip()
  const openRun = (runId: string): void => {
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
    const scope = { projectId: project, range, filters: [], hiddenSourceLabels: [], timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }
    let pending: AbortController | undefined
    function refresh(reader: ReaderClient): void {
      pending?.abort()
      pending = new AbortController()
      const { signal } = pending
      const request = { ...scope, asOf: instant(Date.now()) }
      void reader.getProjectView(request, { signal }).then((reply) => {
        if (signal.aborted) return
        if (!reply.ok) {
          setError(reply.error.kind === 'not-found' ? 'Project not found.' : `Could not open project (${reply.error.kind}).`)
          onProject(null)
          return
        }
        setError(null)
        setShown({ client: reader, request, view: reply.value, meta: { range, indexVersion: reply.meta.indexVersion, scanning: reply.meta.scanning } })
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
  }, [client, id, range, onProject])

  const current = shown?.client === client && shown.request.range === range ? shown : null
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
    <div data-testid="screen-project" className="flex h-full bg-rx-field">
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
              ariaLabel={`${view?.project.name ?? 'Project'} · ${String(view?.totals.runCount ?? 0)} runs · Ctrl+K to search`}
              matched={bucketRuns}
              hoveredRunId={hoveredRunId}
              onHoverRun={onHoverRun}
              onClickRun={(row) => {
                openRun(row.runId)
              }}
            >
              {view === null || view.totals.runCount === 0 ? (
                <p className="pointer-events-none absolute inset-0 grid place-items-center font-mono text-data text-rx-dim">
                  {view === null ? 'Loading…' : 'No runs in range'}
                </p>
              ) : null}
            </GalaxyField>
          </div>
          <Drawer
            view={view}
            runs={{ place: runsPlace, onHoverRun: setHoveredRunId, onOpenRun: openRun }}
            trends={{ client, scope: current?.request ?? null, onBucketRuns: setBucketRuns }}
            onCompare={() => {
              navigate({ screen: 'compare', projectId: id })
            }}
          />
          {tooltip}
        </>
      )}
    </div>
  )
}
