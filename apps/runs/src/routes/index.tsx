// The app's routes. One hash route per screen, so a built page opened from disk or the
// Tauri asset protocol needs no server rewrite:
//
//   #/                 Index
//   #/project/<id>     Project
//   #/run/<id>         Record
//   #/compare[/<id>]   Compare, optionally with ?a=start,end&b=start,end
//   #/sources          Sources
//   #/delivery/<id>    Did it ship? For the goal the run <id> belongs to; opened from Record or
//                      Project. ?pr=<address> names the goal when the run worked on several
//
// `#/gallery`, `#/type-sheet` and `#/canvas-bench` are for checks, not users; nothing in the top
// bar links to them.
// An empty or unknown hash opens the Index, the app's first screen.
//
// Until a screen is built, its route says what will be there.

import { commitId, pullRequestAddress } from 'agent-logs'
import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'

import { APP_NAME } from '../app-name'
import { periodQuery, readPeriods } from '../compare/address'
import type { Periods } from '../compare/address'
import type { BreadcrumbSegment } from '../shell/top-bar'
import { CANVAS_BENCH_ROUTE } from './canvas-bench-ids'
import { GALLERY_ROUTE } from './gallery-ids'
import { TYPE_SHEET_ROUTE } from './type-sheet'

/**
 * The reader's plain readouts (profile, scan, sources), for checks only: nothing links to it.
 */
export const READOUTS_ROUTE = '#/readouts'

/** What a goal's page was opened with. A run opened from it carries both, for the way back. */
export interface GoalPage {
  /** The pull request or commit that names the goal, when the run alone does not. */
  readonly goal?: string
  /** Opened from the project's list, so Back and Escape return there and not to the run. */
  readonly fromList?: true
}

export const goalPageOf = ({ goal, fromList }: GoalPage): GoalPage =>
  ({ ...(goal !== undefined && { goal }), ...(fromList === true && { fromList }) })

export type Route =
  | { readonly screen: 'index' }
  | { readonly screen: 'project'; readonly projectId: string }
  | ({ readonly screen: 'record'; readonly runId: string; readonly returnProjectId?: string; readonly returnDeliveryId?: string } & GoalPage)
  | ({ readonly screen: 'delivery'; readonly runId: string; readonly returnProjectId?: string } & GoalPage)
  | { readonly screen: 'compare'; readonly projectId?: string; readonly periods?: Periods }
  | { readonly screen: 'sources'; readonly panel?: 'sharing' }
  | { readonly screen: 'gallery' }
  | { readonly screen: 'type-sheet' }
  | { readonly screen: 'readouts' }
  | { readonly screen: 'canvas-bench' }

export type Screen = Route['screen']

/** The five screens a person reaches, in the order `app-check shell` visits them. */
export const SCREENS = ['index', 'project', 'record', 'compare', 'sources'] as const

/** Where the app opens: the Index. */
export const START_ROUTE: Route = { screen: 'index' }

function segment(raw: string): string | null {
  if (raw === '') return null
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

/** Reads a hash such as `#/project/p-1`. Anything it does not know opens the start route. */
export function parseHash(hash: string): Route {
  if (hash === GALLERY_ROUTE) return { screen: 'gallery' }
  if (hash === TYPE_SHEET_ROUTE) return { screen: 'type-sheet' }
  if (hash === READOUTS_ROUTE) return { screen: 'readouts' }
  if (hash === CANVAS_BENCH_ROUTE) return { screen: 'canvas-bench' }
  const [path = '', query = ''] = hash.split('?')
  if (path === '#/compare' || path.startsWith('#/compare/')) {
    const raw = path.slice('#/compare/'.length)
    const projectId = segment(raw) ?? ''
    if (raw.includes('/') || (raw !== '' && !projectId) || projectId.trim() !== projectId) return START_ROUTE
    const periods = readPeriods(query)
    return { screen: 'compare', ...(projectId && { projectId }), ...(periods && { periods }) }
  }
  const parts = (path.startsWith('#/delivery/') ? path : hash).replace(/^#/, '').split('/')
  // A hash always starts with '/', so parts[0] is ''.
  if (parts[0] !== '' || parts.length < 2) return START_ROUTE
  const [, head = '', id = '', ...rest] = parts
  if (rest.length > 0) return START_ROUTE
  switch (head) {
    case '':
      return parts.length === 2 ? { screen: 'index' } : START_ROUTE
    case 'sources':
      return id === '' ? { screen: 'sources' } : id === 'sharing' ? { screen: 'sources', panel: 'sharing' } : START_ROUTE
    case 'project': {
      const projectId = segment(id)
      return projectId === null ? START_ROUTE : { screen: 'project', projectId }
    }
    case 'run': {
      const runId = segment(id)
      return runId === null ? START_ROUTE : { screen: 'record', runId }
    }
    case 'delivery': {
      const runId = segment(id)
      const named = new URLSearchParams(query)
      const goal = pullRequestAddress(named.get('pr') ?? '') ?? commitId(named.get('commit') ?? '')
      return runId === null ? START_ROUTE : { screen: 'delivery', runId, ...(goal !== null && { goal }) }
    }
    default:
      return START_ROUTE
  }
}

export function hashOf(route: Route): string {
  switch (route.screen) {
    case 'index':
      return '#/'
    case 'project':
      return `#/project/${encodeURIComponent(route.projectId)}`
    case 'record':
      return `#/run/${encodeURIComponent(route.runId)}`
    case 'delivery':
      return `#/delivery/${encodeURIComponent(route.runId)}${route.goal === undefined ? '' : `?${commitId(route.goal) === null ? 'pr' : 'commit'}=${encodeURIComponent(route.goal)}`}`
    case 'compare':
      return '#/compare' + (route.projectId ? '/' + encodeURIComponent(route.projectId) : '') + periodQuery(route.periods)
    case 'sources':
      return route.panel === undefined ? '#/sources' : `#/sources/${route.panel}`
    case 'gallery':
      return GALLERY_ROUTE
    case 'type-sheet':
      return TYPE_SHEET_ROUTE
    case 'readouts':
      return READOUTS_ROUTE
    case 'canvas-bench':
      return CANVAS_BENCH_ROUTE
  }
}

export type Navigate = (route: Route) => void

function currentRoute(): Route {
  const route = parseHash(window.location.hash)
  const state: unknown = window.history.state
  if ((route.screen !== 'record' && route.screen !== 'delivery') || state === null || typeof state !== 'object') return route
  return {
    ...route,
    ...('returnProjectId' in state && typeof state.returnProjectId === 'string' ? { returnProjectId: state.returnProjectId } : {}),
    ...('returnDeliveryId' in state && typeof state.returnDeliveryId === 'string' ? { returnDeliveryId: state.returnDeliveryId } : {}),
    ...('goal' in state && typeof state.goal === 'string' ? { goal: state.goal } : {}),
    ...('fromList' in state && state.fromList === true ? { fromList: true } : {}),
  }
}

/** The route the window shows, and a way to change it. Back and Forward work through the hash. */
export function useRoute(): readonly [Route, Navigate] {
  const [route, setRoute] = useState(currentRoute)

  useEffect(() => {
    // The first launch has no hash: show the start route's own hash, without a history entry.
    if (window.location.hash === '') {
      window.history.replaceState(null, '', hashOf(START_ROUTE))
      setRoute(currentRoute())
    }
    const onChange = (): void => {
      setRoute(currentRoute())
    }
    window.addEventListener('popstate', onChange)
    window.addEventListener('hashchange', onChange)
    return () => {
      window.removeEventListener('popstate', onChange)
      window.removeEventListener('hashchange', onChange)
    }
  }, [])

  const navigate = useCallback<Navigate>((route) => {
    const next = hashOf(route)
    if (window.location.hash === next) return
    const returnProjectId = route.screen === 'record' || route.screen === 'delivery' ? route.returnProjectId : undefined
    const returnDeliveryId = route.screen === 'record' ? route.returnDeliveryId : undefined
    const goal = route.screen === 'record' || route.screen === 'delivery' ? goalPageOf(route) : {}
    window.history.pushState(returnProjectId === undefined && returnDeliveryId === undefined ? null : { returnProjectId, returnDeliveryId, ...goal }, '', next)
    setRoute(currentRoute())
  }, [])

  return [route, navigate] as const
}

/** Range tabs are live on Index and Project and dimmed elsewhere. */
export function rangeTabsActive(route: Route): boolean {
  return route.screen === 'index' || route.screen === 'project'
}

/** The project name and run title the Record screen's `getRecordView` gave. */
export interface RecordNames {
  readonly runId: string
  readonly project: string
  readonly projectId: string
  readonly title: string
}

/**
 * The breadcrumb for each screen. The Project name and the Run title
 * come from the screen's own call: Record's from `record` once its `getRecordView` answers,
 * Project's from getProjectView, and Compare's from its scoped view. Until then the segment names the screen. No segment
 * carries a leading `>` or `<`.
 */
export function breadcrumbsFor(route: Route, navigate: Navigate, record: RecordNames | null = null, projectName?: string, compareProject?: string): readonly BreadcrumbSegment[] {
  const toIndex = (): void => {
    navigate({ screen: 'index' })
  }
  const allProjects: BreadcrumbSegment = { label: 'All projects', onClick: toIndex }
  switch (route.screen) {
    case 'index':
      return [{ label: 'All projects' }]
    case 'project':
      return [allProjects, { label: projectName ?? 'Project' }]
    case 'delivery': {
      const { runId, returnProjectId } = route
      if (route.fromList === true && returnProjectId !== undefined) {
        return [allProjects, { label: projectName ?? 'Project', onClick: () => { navigate({ screen: 'project', projectId: returnProjectId }) } }, { label: 'Did it ship?' }]
      }
      const toRun = (): void => { navigate({ screen: 'record', runId, ...(returnProjectId !== undefined && { returnProjectId }) }) }
      return [allProjects, { label: 'Run', onClick: toRun }, { label: 'Did it ship?' }]
    }
    case 'record':
      if (route.returnDeliveryId !== undefined) {
        const { returnDeliveryId: runId, returnProjectId } = route
        const toDelivery = (): void => { navigate({ screen: 'delivery', runId, ...goalPageOf(route), ...(returnProjectId !== undefined && { returnProjectId }) }) }
        return [allProjects, { label: 'Did it ship?', onClick: toDelivery }, { label: record?.runId === route.runId ? record.title : 'Run' }]
      }
      if (record?.runId !== route.runId) return [allProjects, { label: 'Project' }, { label: 'Run' }]
      return [allProjects, { label: record.project, onClick: () => { navigate({ screen: 'project', projectId: record.projectId }) } }, { label: record.title }]
    case 'compare':
      if (route.projectId && compareProject) {
        const projectId = route.projectId
        const onClick = (): void => { navigate({ screen: 'project', projectId }) }
        return [allProjects, { label: compareProject, onClick }, { label: 'Compare periods' }]
      }
      return [allProjects, { label: 'Compare periods' }]
    case 'sources':
      return [allProjects, { label: 'Sources' }]
    case 'gallery':
      return [allProjects, { label: 'Gallery' }]
    case 'type-sheet':
      return [allProjects, { label: 'Type sheet' }]
    case 'readouts':
      return [allProjects, { label: 'Readouts' }]
    case 'canvas-bench':
      return [allProjects, { label: 'Canvas bench' }]
  }
}

/** What each screen will hold. */
const COMING: Readonly<Record<(typeof SCREENS)[number], { readonly title: string; readonly body: string }>> = {
  index: {
    title: 'Index',
    body: 'Every run as a dot, grouped by project, with the model legend, the source filter and runs per day.',
  },
  project: {
    title: 'Project',
    body: "One project's runs: totals, the runs table, trends and the by-tool split.",
  },
  record: {
    title: 'Record',
    body: "One run's record: the river of steps, the stats strip, the step table and each step's detail.",
  },
  compare: {
    title: 'Compare periods',
    body: 'Two time windows side by side: runs, tokens, spend and tool mix.',
  },
  sources: {
    title: 'Sources',
    body: `The folders ${APP_NAME} reads, each with its files, size, range, last scan and status, and the storage setting.`,
  },
}

/** The body of a screen not built yet. */
export function ComingScreen({ screen, children }: { readonly screen: (typeof SCREENS)[number]; readonly children?: ReactNode }) {
  const coming = COMING[screen]
  return (
    <div className="h-full overflow-auto bg-rx-field p-[var(--rx-space-lg)]" data-testid={`screen-${screen}`}>
      <div className="max-w-[560px] rounded-md border border-rx-border bg-rx-panel px-5 py-4">
        <h1 className="font-sans text-body font-semibold text-rx-fg">{coming.title}</h1>
        <p className="mt-1 font-sans text-body text-rx-dim">{coming.body}</p>
        <p className="mt-2 font-mono text-micro text-rx-muted">Not built yet.</p>
        {children}
      </div>
    </div>
  )
}
