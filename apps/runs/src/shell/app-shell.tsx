// `AppShell`: every route mounts inside it. `100vw × 100vh`, the top
// bar, then the screen. No sidebars and no other navigation.

import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

import { isMac } from '@/lib/platform'

import { breadcrumbsFor, goalPageOf, hashOf, rangeTabsActive } from '../routes'
import type { Navigate, RecordNames, Route } from '../routes'
import type { ReaderClient } from '../reader/api'
import { TopBar } from './top-bar'
import type { TimeRangeKey } from './top-bar'
import { useSourcesSummary } from './use-sources-summary'
import type { SourcesSummary } from './use-sources-summary'
import { useScreenFocus } from './use-screen-focus'

/** macOS draws its traffic lights over a framed window's top-left corner; Windows draws its own title bar. */
const MAC_WINDOW_INSET = 72

function windowInset(): number {
  return isMac() ? MAC_WINDOW_INSET : 0
}

export interface AppShellProps {
  readonly appName: string
  readonly route: Route
  readonly navigate: Navigate
  readonly client: ReaderClient | null
  /** What the reader says of the sources. The App owns it, since Project and Compare count them; left out, the shell asks. */
  readonly sources?: SourcesSummary
  /** The range in force. The App owns it, since the Index reads it; left out, the shell keeps its own. */
  readonly range?: TimeRangeKey
  readonly onRangeChange?: (range: TimeRangeKey) => void
  /** Escape returns to this project when a dot opened the current record. */
  readonly recordProjectId?: string | null
  readonly projectName?: string | undefined
  readonly compareProject?: string | undefined
  /** The Record screen's project and title for the breadcrumb; null until its call answers. */
  readonly recordNames?: RecordNames | null
  /** The top bar's search trigger. */
  readonly onOpenSearch?: () => void
  readonly children: ReactNode
}

const NOTHING = (): void => undefined

export function AppShell({ appName, route, navigate, client, sources: sourcesProp, range: rangeProp, onRangeChange, recordProjectId = null, projectName, compareProject, recordNames = null, onOpenSearch = NOTHING, children }: AppShellProps) {
  // ui.range feeds getIndexView and getProjectView.
  const [ownRange, setOwnRange] = useState<TimeRangeKey>('30d')
  const range = rangeProp ?? ownRange
  const setRange = onRangeChange ?? setOwnRange
  const ownSources = useSourcesSummary(sourcesProp === undefined ? client : null)
  const sources = sourcesProp ?? ownSources
  const onProject = route.screen === 'project'

  const backProject = route.screen === 'record' ? recordProjectId : null
  const backDelivery = route.screen === 'record' ? route.returnDeliveryId ?? null : null
  const backList = route.screen === 'delivery' && route.fromList === true ? route.returnProjectId ?? null : null
  const backRun = route.screen === 'delivery' && backList === null ? route.runId : null
  // A comparison goes back to its project, or to the Index when it covers all of them.
  const backCompare = route.screen === 'compare' ? route.projectId ?? '' : null
  // The project a run was opened from, carried through "Did it ship?" and back.
  const fromProject = route.screen === 'record' || route.screen === 'delivery' ? route.returnProjectId : undefined

  // Esc returns from a dot or a comparison to Project, then to Index; and from a run to the delivery that opened it, then to its run, or to the project's list that opened it. A field or an open dialog keeps its own Esc.
  useEffect(() => {
    if (!onProject && backProject === null && backDelivery === null && backRun === null && backList === null && backCompare === null) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('[role="dialog"]') !== null) return
      const target = event.target
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [role="dialog"]') !== null)) {
        return
      }
      const carried = fromProject === undefined ? {} : { returnProjectId: fromProject }
      if (backDelivery !== null) navigate({ screen: 'delivery', runId: backDelivery, ...carried, ...(route.screen === 'record' ? goalPageOf(route) : {}) })
      else if (backList !== null) navigate({ screen: 'project', projectId: backList })
      else if (backRun !== null) navigate({ screen: 'record', runId: backRun, ...carried })
      else if (backCompare !== null && backCompare !== '') navigate({ screen: 'project', projectId: backCompare })
      else navigate(backProject === null ? { screen: 'index' } : { screen: 'project', projectId: backProject })
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
    }
  }, [onProject, backProject, backDelivery, backRun, backList, backCompare, fromProject, route, navigate])

  const mainRef = useRef<HTMLElement>(null)
  // Compare's address holds its periods too: picking one is not another screen.
  useScreenFocus(mainRef, hashOf(route).split('?a=')[0] ?? '', route.screen === 'index')
  const breadcrumbs = breadcrumbsFor(route, navigate, recordNames, projectName, compareProject)

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-rx-bar text-rx-fg" data-testid="app-shell" data-screen={route.screen}>
      <TopBar
        appName={appName}
        breadcrumbs={breadcrumbs}
        showEscProjectButton={onProject}
        range={range}
        rangeTabsActive={rangeTabsActive(route)}
        sourceLabelCount={sources.labelCount}
        sourceDot={sources.dot}
        sourcesActive={route.screen === 'sources'}
        windowInset={windowInset()}
        onOpenSearch={onOpenSearch}
        onRangeChange={setRange}
        onOpenSources={() => {
          navigate({ screen: 'sources' })
        }}
        onEscProject={() => {
          navigate({ screen: 'index' })
        }}
      />
      <main
        ref={mainRef}
        tabIndex={-1}
        aria-label={breadcrumbs.at(-1)?.label}
        className="min-h-0 flex-1 overflow-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-rx-focus"
        data-testid={`route-${route.screen}`}
      >
        {children}
      </main>
    </div>
  )
}
