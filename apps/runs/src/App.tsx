import type { Project } from 'agent-logs'
import { invoke } from '@tauri-apps/api/core'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'

import { APP_NAME } from './app-name'
import { FilterBar } from './components/filter-bar'
import type { CompareView, IndexView } from './reader/api'
import type { StartedReader } from './reader/start-reader'
import type { DrawerTab } from './project/drawer'
import type { GoalsPlace } from './project/goals-tab'
import type { RunsTablePlace } from './project/runs-table'
import { goalPageOf, useRoute } from './routes'
import type { Navigate, RecordNames, Route } from './routes'
import { CompareScreen } from './routes/compare-screen'
import { DeliveryScreen } from './routes/delivery-screen'
import { CanvasBench } from './routes/canvas-bench'
import { IndexScreen } from './routes/index-screen'
import type { IndexSearch } from './routes/index-screen'
import { ProjectScreen } from './routes/project-screen'
import { RecordScreen } from './routes/record-screen'
import { Gallery } from './routes/gallery'
import { SourcesScreen } from './routes/sources'
import { TypeSheet } from './routes/type-sheet'
import { ScanReadout } from './scan-readout'
import { CompareReadout } from './compare-readout'
import { IndexReadout } from './index-readout'
import { ProjectReadout } from './project-readout'
import { RecordReadout } from './record-readout'
import { SearchReadout } from './search-readout'
import { SourcesReadout } from './sources-readout'
import { chipOfFile, chipOfSuggestion, chipOfTool, filtersOf, withChip, withoutChip } from './search/filter-chips'
import type { FilterChip } from './search/filter-chips'
import { SearchPalette } from './search/search-palette'
import { useRecentRuns } from './search/use-recent-runs'
import type { ScopedView } from './search/use-recent-runs'
import { useSearch } from './search/use-search'
import type { SearchScope } from './search/use-search'
import { AppShell } from './shell/app-shell'
import type { TimeRangeKey } from './shell/top-bar'
import { failureText } from './lib/error-text'
import { useSourcesSummary } from './shell/use-sources-summary'

interface ProfileInfo {
  readonly appName: string
  readonly profileDir: string | null
  readonly configDir: string
  readonly dataDir: string
}

function isProfileInfo(value: unknown): value is ProfileInfo {
  if (typeof value !== 'object' || value === null) return false
  return (
    'appName' in value &&
    typeof value.appName === 'string' &&
    'profileDir' in value &&
    (value.profileDir === null || typeof value.profileDir === 'string') &&
    'configDir' in value &&
    typeof value.configDir === 'string' &&
    'dataDir' in value &&
    typeof value.dataDir === 'string'
  )
}

function useProfile(): ProfileInfo | null {
  const [profile, setProfile] = useState<ProfileInfo | null>(null)
  useEffect(() => {
    if (!('__TAURI_INTERNALS__' in window)) return
    let cancelled = false
    void invoke<unknown>('profile_info')
      .then((result) => {
        if (!cancelled && isProfileInfo(result)) setProfile(result)
      })
      .catch(() => {
        // Standalone web preview runs without Tauri IPC.
      })
    return () => {
      cancelled = true
    }
  }, [])
  return profile
}

/**
 * The reader's plain readouts on `#/readouts`, which nothing links to: the profile the app runs in
 * (`app-check smoke` reads it), the scan readout (`app-check scan`) and the sources readout
 * (`app-check sources-api`, `files`) and the index, search, record, compare and project readouts (`app-check index-api`, `search-api`, `record-api`, `compare-api`, `project-api`).
 */
function Readouts({ profile, reader }: { readonly profile: ProfileInfo | null; readonly reader: StartedReader | null }) {
  return (
    <div className="h-full overflow-auto bg-rx-field p-[var(--rx-space-lg)]" data-testid="screen-readouts">
      <div className="max-w-[960px] space-y-1 rounded-md border border-rx-border bg-rx-panel px-5 py-4 font-mono text-micro text-rx-dim">
        <div className="text-rx-fg" data-testid="shell-status">
          {APP_NAME} shell ready
        </div>
        {profile !== null ? (
          <>
            <div data-testid="profile-mode">profile: {profile.profileDir ?? 'default'}</div>
            <div data-testid="profile-data-dir">data: {profile.dataDir}</div>
          </>
        ) : null}
        <ScanReadout reader={reader} />
        <SourcesReadout reader={reader} />
        <IndexReadout reader={reader} />
        <SearchReadout reader={reader} />
        <RecordReadout reader={reader} />
        <CompareReadout reader={reader} />
        <ProjectReadout reader={reader} />
      </div>
    </div>
  )
}

interface ScreenProps {
  readonly route: Route
  readonly navigate: Navigate
  readonly range: TimeRangeKey
  readonly profile: ProfileInfo | null
  readonly reader: StartedReader | null
  readonly onProject: (project: Project | null) => void
  readonly runsPlace: RefObject<RunsTablePlace | null>
  readonly goalsPlace: RefObject<GoalsPlace | null>
  readonly tabPlace: RefObject<DrawerTab>
  readonly projectCursor: RefObject<string | null>
  readonly runCursor: RefObject<{ readonly projectId: string; readonly runId: string } | null>
  readonly onCompareProject: (project: CompareView['scopeProject']) => void
  readonly onRecordNames: (names: RecordNames | null) => void
  readonly chips: readonly FilterChip[]
  readonly onChips: (update: (chips: readonly FilterChip[]) => readonly FilterChip[]) => void
  readonly hiddenSources: readonly string[]
  readonly onHiddenSources: (labels: readonly string[]) => void
  readonly sourceLabels: readonly string[]
  readonly search: IndexSearch | null
  readonly onView: (view: IndexView, scope: SearchScope) => void
}

const NO_CHIPS: readonly FilterChip[] = []
const NO_HIDDEN: readonly string[] = []
const timeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone

function Screen({ route, navigate, range, profile, reader, onProject, runsPlace, goalsPlace, tabPlace, projectCursor, runCursor, onCompareProject, onRecordNames, chips, onChips, hiddenSources, onHiddenSources, sourceLabels, search, onView }: ScreenProps) {
  const filters = useMemo(() => filtersOf(chips), [chips])
  const barChips = useMemo(() => chips.map((c) => ({ id: c.id, label: c.label, title: c.filter.value })), [chips])
  const narrowing = useMemo(() => ({ filters, hiddenSourceLabels: hiddenSources }), [filters, hiddenSources])
  const removeChip = (id: string): void => {
    onChips((c) => withoutChip(c, id))
  }
  // Project and Compare share this one line; a cleared filter is cleared on the Index too.
  const filterBar = (
    <FilterBar
      sources={{ labels: sourceLabels, hidden: hiddenSources }}
      chips={barChips}
      onRemoveChip={removeChip}
      onResetAll={() => {
        onChips(() => NO_CHIPS)
        onHiddenSources(NO_HIDDEN)
      }}
    />
  )
  switch (route.screen) {
    case 'gallery':
      return <Gallery />
    case 'type-sheet':
      return <TypeSheet />
    case 'sources':
      return <SourcesScreen client={reader?.client ?? null} showSharing={route.panel === 'sharing'} />
    case 'readouts':
      return <Readouts profile={profile} reader={reader} />
    case 'canvas-bench':
      return <CanvasBench />
    case 'index':
      return (
        <IndexScreen
          client={reader?.client ?? null}
          range={range}
          onOpenSources={() => {
            navigate({ screen: 'sources' })
          }}
          filters={filters}
          chips={barChips}
          onRemoveChip={removeChip}
          onResetFilters={() => {
            onChips(() => NO_CHIPS)
          }}
          hiddenSources={hiddenSources}
          onHiddenSources={onHiddenSources}
          search={search}
          onOpenProject={(projectId) => {
            navigate({ screen: 'project', projectId })
          }}
          cursor={projectCursor}
          onView={onView}
        />
      )
    case 'record':
      return <RecordScreen client={reader?.client ?? null} runId={route.runId} onCrumbs={onRecordNames} onSharing={() => { navigate({ screen: 'sources', panel: 'sharing' }) }} onDelivery={() => { navigate({ screen: 'delivery', runId: route.runId, ...(route.returnProjectId !== undefined && { returnProjectId: route.returnProjectId }) }) }} />
    case 'delivery':
      return <DeliveryScreen key={`${route.runId} ${route.goal ?? ''}`} client={reader?.client ?? null} runId={route.runId} goal={route.goal ?? null} onOpenRun={(runId) => { navigate({ screen: 'record', runId, returnDeliveryId: route.runId, ...goalPageOf(route), ...(route.returnProjectId !== undefined && { returnProjectId: route.returnProjectId }) }) }} />
    case 'project':
      return <ProjectScreen key={route.projectId} id={route.projectId} client={reader?.client ?? null} range={range} narrowing={narrowing} filterBar={filterBar} navigate={navigate} onProject={onProject} runsPlace={runsPlace} goalsPlace={goalsPlace} tabPlace={tabPlace} cursor={runCursor} />
    case 'compare':
      return <CompareScreen client={reader?.client ?? null} route={route} narrowing={narrowing} filterBar={filterBar} navigate={navigate} onProject={onCompareProject} />
  }
}

/** ⌘K on a Mac, Ctrl+K elsewhere; either opens the palette, from any screen. */
const isSearchKey = (event: KeyboardEvent): boolean => (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k'

export function App({ reader }: { readonly reader: StartedReader | null }) {
  const profile = useProfile()
  const [route, navigate] = useRoute()
  const [range, setRange] = useState<TimeRangeKey>('30d')
  const [project, setProject] = useState<Project | null>(null)
  const [recordNames, setRecordNames] = useState<RecordNames | null>(null)
  // Project unmounts while a run is open. Its runs table finds its sort and scroll here on the way
  // back; any other screen forgets them, so the next visit opens newest first.
  const runsPlace = useRef<RunsTablePlace | null>(null)
  const goalsPlace = useRef<GoalsPlace | null>(null)
  const tabPlace = useRef<DrawerTab>('totals')
  // Where the arrow keys are in each galaxy. The way back to the Index is to the project last open.
  const projectCursor = useRef<string | null>(null)
  const runCursor = useRef<{ readonly projectId: string; readonly runId: string } | null>(null)
  const openProjectId = route.screen === 'project' ? route.projectId : null
  useEffect(() => {
    if (openProjectId !== null) projectCursor.current = openProjectId
  }, [openProjectId])
  useEffect(() => {
    if (route.screen !== 'project' && route.screen !== 'record') runsPlace.current = null
    // The list of goals keeps its place through a goal's page too.
    if (route.screen !== 'project' && route.screen !== 'record' && route.screen !== 'delivery') {
      goalsPlace.current = null
      tabPlace.current = 'totals'
    }
  }, [route.screen])
  const onRecordNames = useCallback((names: RecordNames | null) => {
    setRecordNames(names)
  }, [])

  const [scopeProject, setScopeProject] = useState<CompareView['scopeProject']>(null)
  const compareProject = route.screen === 'compare' && scopeProject?.id === route.projectId ? scopeProject?.name : undefined
  const client = reader?.client ?? null
  const sources = useSourcesSummary(client)

  // The search palette and the filter chips its picks add.
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [chips, setChips] = useState<readonly FilterChip[]>(NO_CHIPS)
  // The source labels unchecked on the Index. With the chips, they narrow Project and Compare too.
  const [hiddenSources, setHiddenSources] = useState(NO_HIDDEN)
  // The Index's newest reply while it is on screen: the empty palette lists its newest runs without
  // asking the reader. Off the Index nothing refreshes it, so it is dropped.
  const [heldView, setHeldView] = useState<ScopedView | null>(null)
  useEffect(() => {
    if (route.screen !== 'index') setHeldView(null)
  }, [route.screen])
  const onView = useCallback((view: IndexView, scope: SearchScope) => {
    setHeldView({ view, scope })
  }, [])
  const zone = useMemo(timeZone, [])
  const filters = useMemo(() => filtersOf(chips), [chips])
  const searchScope = useMemo(() => ({ range, filters, hiddenSourceLabels: hiddenSources }), [range, filters, hiddenSources])
  const searched = useSearch(client, paletteOpen, query, searchScope, zone)
  const recent = useRecentRuns(client, paletteOpen, searchScope, zone, heldView)
  const hasQuery = query.trim() !== ''
  const recentError = recent.error === null ? null : failureText('Your recent runs did not load.', 'Type to search, or close this and open it again.', recent.error)
  const { result, seq } = searched
  const indexSearch = useMemo<IndexSearch | null>(() => (paletteOpen && hasQuery && result !== null ? { seq, result } : null), [paletteOpen, hasQuery, result, seq])

  const openSearch = useCallback(() => {
    setQuery('')
    setPaletteOpen(true)
  }, [])

  useEffect(() => {
    document.title = APP_NAME
    performance.mark('runs:first-paint')
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!isSearchKey(event) || event.defaultPrevented) return
      // Another dialog (a confirm on Sources) keeps the keyboard until it closes.
      if (!paletteOpen && document.querySelector('[role="dialog"]') !== null) return
      event.preventDefault()
      if (!paletteOpen) openSearch()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
    }
  }, [paletteOpen, openSearch])

  const addChip = (chip: FilterChip): void => {
    setChips((c) => withChip(c, chip))
    setPaletteOpen(false)
    // The chip narrows the Index: show it there.
    navigate({ screen: 'index' })
  }

  return (
    <AppShell
      appName={APP_NAME}
      route={route}
      navigate={navigate}
      client={client}
      sources={sources}
      range={range}
      onRangeChange={setRange}
      projectName={(route.screen === 'project' && project?.id === route.projectId) || (route.screen === 'delivery' && project?.id === route.returnProjectId) ? project?.name : undefined}
      recordProjectId={route.screen === 'record' ? route.returnProjectId ?? null : null}
      compareProject={compareProject}
      recordNames={recordNames}
      onOpenSearch={openSearch}
    >
      <Screen
        route={route}
        navigate={navigate}
        range={range}
        profile={profile}
        reader={reader}
        onProject={setProject}
        runsPlace={runsPlace}
        goalsPlace={goalsPlace}
        tabPlace={tabPlace}
        projectCursor={projectCursor}
        runCursor={runCursor}
        onCompareProject={setScopeProject}
        onRecordNames={onRecordNames}
        chips={chips}
        onChips={setChips}
        hiddenSources={hiddenSources}
        onHiddenSources={setHiddenSources}
        sourceLabels={sources.labels}
        search={indexSearch}
        onView={onView}
      />
      <SearchPalette
        open={paletteOpen}
        query={query}
        results={result}
        recent={recent.rows}
        loading={hasQuery ? searched.loading : recent.loading}
        error={!hasQuery ? recentError : searched.error === null ? null : failureText('The search did not finish.', 'Change a word to search again.', searched.error)}
        onOpenChange={setPaletteOpen}
        onQueryChange={setQuery}
        onSelectRun={(row) => {
          setPaletteOpen(false)
          navigate({ screen: 'record', runId: row.runId })
        }}
        onSelectFile={(hit) => {
          addChip(chipOfFile(hit))
        }}
        onSelectTool={(hit) => {
          addChip(chipOfTool(hit))
        }}
        onApplyFilter={(suggestion) => {
          addChip(chipOfSuggestion(suggestion))
        }}
      />
    </AppShell>
  )
}
