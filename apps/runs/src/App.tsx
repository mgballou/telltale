import { invoke } from '@tauri-apps/api/core'
import { useCallback, useEffect, useState } from 'react'

import { APP_NAME } from './app-name'
import type { StartedReader } from './reader/start-reader'
import { ComingScreen, useRoute } from './routes'
import type { Navigate, RecordNames, Route } from './routes'
import { CanvasBench } from './routes/canvas-bench'
import { IndexScreen } from './routes/index-screen'
import { RecordScreen } from './routes/record-screen'
import { Gallery } from './routes/gallery'
import { SourcesScreen } from './routes/sources'
import { TypeSheet } from './routes/type-sheet'
import { ScanReadout } from './scan-readout'
import { IndexReadout } from './index-readout'
import { RecordReadout } from './record-readout'
import { SearchReadout } from './search-readout'
import { SourcesReadout } from './sources-readout'
import { AppShell } from './shell/app-shell'
import type { TimeRangeKey } from './shell/top-bar'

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
 * (`app-check sources-api`, `files`) and the index, search and record readouts (`app-check index-api`, `search-api`, `record-api`).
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
  readonly onRecordNames: (names: RecordNames | null) => void
}

function Screen({ route, navigate, range, profile, reader, onRecordNames }: ScreenProps) {
  switch (route.screen) {
    case 'gallery':
      return <Gallery />
    case 'type-sheet':
      return <TypeSheet />
    case 'sources':
      return <SourcesScreen client={reader?.client ?? null} />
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
        />
      )
    case 'record':
      return <RecordScreen client={reader?.client ?? null} runId={route.runId} onCrumbs={onRecordNames} />
    case 'project':
    case 'compare':
      return <ComingScreen screen={route.screen} />
  }
}

export function App({ reader }: { readonly reader: StartedReader | null }) {
  const profile = useProfile()
  const [route, navigate] = useRoute()
  const [range, setRange] = useState<TimeRangeKey>('30d')
  // The Record screen names its project and title for the breadcrumb once getRecordView answers.
  const [recordNames, setRecordNames] = useState<RecordNames | null>(null)
  const onRecordNames = useCallback((names: RecordNames | null) => {
    setRecordNames(names)
  }, [])

  useEffect(() => {
    document.title = APP_NAME
    performance.mark('runs:first-paint')
  }, [])

  return (
    <AppShell appName={APP_NAME} route={route} navigate={navigate} client={reader?.client ?? null} range={range} onRangeChange={setRange} recordNames={recordNames}>
      <Screen route={route} navigate={navigate} range={range} profile={profile} reader={reader} onRecordNames={onRecordNames} />
    </AppShell>
  )
}
