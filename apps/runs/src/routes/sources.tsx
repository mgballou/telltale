// The Sources screen, without a storage panel yet. It reads `getSourcesView`, fetched again on `sources-changed`,
// around each scan and as the index fills; `getScanStatus` on mount; and the scan events for
// each row's live progress.
//
// "+ Add folder" opens the native folder picker (`@tauri-apps/plugin-dialog`) and hands the
// folder to `addSource`. A check cannot click a native dialog: `app-check sources-edit` answers
// the picker's IPC call with its fixture folder, and every step after the picker runs as a
// person's click would.

import { absPath } from 'agent-logs'
import type { FileAccessReason, ScanProgress, Source, SourceId } from 'agent-logs'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'

import { About } from '@/components/about'
import { Button } from '@/components/primitives/button'
import { SourcesTable } from '@/components/SourcesTable'
import { StoragePanel } from '@/components/storage/StoragePanel'

import { APP_NAME } from '../app-name'
import type { ApiError, ReaderClient, ReaderEvent, SourcesView } from '../reader/api'
import { normalizedRoot } from '../reader/sources/id'
import { SharingPanel } from '../share/sharing-panel'
import type { ShareHost } from '../share/share-host'
import { nativeShareHost } from '../share/share-host'

export const SOURCES_SUBTITLE = `${APP_NAME} reads session logs where they live. Add any folder: this machine, a synced drive, a VM mount, a teammate’s export.`
/** No plan-window clause. */
export const SOURCES_FOOTER = 'Estimated dollars use list prices.'
/** How often "last scan" times move on while the screen is open. */
const CLOCK_MS = 30_000

/** The native folder picker; null when the person cancels it. */
export async function pickFolderNative(): Promise<string | null> {
  const picked = await openDialog({ directory: true, multiple: false, title: 'Add a log folder' })
  return typeof picked === 'string' ? picked : null
}

/** A failed call, in words for the error bar under the table. */
export function errorText(error: ApiError, sources: readonly Source[]): string {
  const labelOf = (id: string): string => sources.find((s) => s.id === id)?.label ?? 'another source'
  switch (error.kind) {
    case 'source-exists':
      return `That folder is already a source (${labelOf(error.sourceId)}).`
    case 'source-overlaps':
      return `That folder overlaps ${error.path}, which is already a source (${labelOf(error.sourceId)}).`
    case 'source-unreadable':
      return error.reason === 'not-found' ? `${error.path} was not found.` : `${APP_NAME} cannot read ${error.path} (${error.reason}).`
    case 'copy-running':
      return 'App storage is being updated. Save again when it finishes.'
    case 'preview-stale':
      return 'The stored copies changed. Save again.'
    case 'scan-running':
      return 'A scan is reading that folder. Try again when it finishes.'
    case 'cancelled':
      return 'Cancelled.'
    case 'invalid-request':
      return `${error.field}: ${error.why}`
    case 'not-found':
      return `That ${error.what} is gone. The list has been refreshed.`
    case 'internal':
    case 'storage-failed':
      return error.why
    case 'log-file-missing':
    case 'stale-cursor':
      return error.kind
  }
}

// ---------------------------------------------------------------------------------------------
// Why each root failed. A scan reports it once, as a `scan-problem` on the root's own path, and
// `Source.status === 'error'` does not carry it. The screen can mount after that scan, so one
// listener per client keeps the answer for the window's life.

type RootErrors = ReadonlyMap<SourceId, FileAccessReason>

interface RootErrorStore {
  readonly get: () => RootErrors
  readonly listen: (onChange: () => void) => () => void
  /** Roots we know, to match each problem's path against. */
  readonly know: (sources: readonly Source[]) => void
}

const stores = new WeakMap<ReaderClient, RootErrorStore>()

export function rootErrorStore(client: ReaderClient): RootErrorStore {
  const found = stores.get(client)
  if (found !== undefined) return found
  let errors: RootErrors = new Map()
  const roots = new Map<SourceId, string>()
  const listeners = new Set<() => void>()
  const set = (next: RootErrors): void => {
    errors = next
    for (const l of [...listeners]) l()
  }
  client.subscribe((event: ReaderEvent) => {
    if (event.kind === 'scan-started') {
      // A new scan of a source reports its root again; until then it has no known failure.
      if (event.sourceIds.some((id) => errors.has(id))) {
        set(new Map([...errors].filter(([id]) => !event.sourceIds.includes(id))))
      }
      return
    }
    if (event.kind !== 'scan-problem' || event.report.problem.kind !== 'unreadable') return
    const { sourceId, path } = event.report
    const root = roots.get(sourceId)
    if (root !== undefined && normalizedRoot(path) !== root) return
    set(new Map([...errors, [sourceId, event.report.problem.reason]]))
  })
  const store: RootErrorStore = {
    get: () => errors,
    listen: (onChange) => {
      listeners.add(onChange)
      return () => {
        listeners.delete(onChange)
      }
    },
    know: (sources) => {
      for (const s of sources) roots.set(s.id, normalizedRoot(s.rootPath))
    },
  }
  stores.set(client, store)
  return store
}

const NO_ERRORS: RootErrors = new Map()
const noop = (): (() => void) => () => undefined

function useRootErrors(client: ReaderClient | null): RootErrors {
  const store = client === null ? null : rootErrorStore(client)
  return useSyncExternalStore(store?.listen ?? noop, () => store?.get() ?? NO_ERRORS)
}

// ---------------------------------------------------------------------------------------------

interface LiveScan {
  readonly running: boolean
  readonly progress: ReadonlyMap<SourceId, ScanProgress>
}

const IDLE: LiveScan = { running: false, progress: new Map() }

export interface SourcesScreenProps {
  readonly client: ReaderClient | null
  /** The folder picker. Tests pass their own; the app uses the native one. */
  readonly pickFolder?: () => Promise<string | null>
  /** The clock for "last scan". */
  readonly clock?: () => number
  /** Opened from a run's Share button: show the Sharing panel. */
  readonly showSharing?: boolean
  /** The saved address and shared runs. Tests pass their own; the app uses Rust. */
  readonly shareHost?: ShareHost
}

export function SourcesScreen({ client, pickFolder = pickFolderNative, clock = Date.now, showSharing = false, shareHost = nativeShareHost }: SourcesScreenProps) {
  const [view, setView] = useState<SourcesView | null>(null)
  const [scan, setScan] = useState<LiveScan>(IDLE)
  const [editingId, setEditingId] = useState<SourceId | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [rescanAllAsked, setRescanAllAsked] = useState(false)
  const [rescanning, setRescanning] = useState<ReadonlySet<SourceId>>(new Set())
  const [adding, setAdding] = useState(false)
  const [copyProgress, setCopyProgress] = useState<{ readonly bytesDone: number; readonly bytesTotal: number } | null>(null)
  const [copyError, setCopyError] = useState<string | null>(null)
  const [now, setNow] = useState(clock)
  const rootErrors = useRootErrors(client)
  const [refreshKey, setRefreshKey] = useState(0)
  const refresh = useCallback(() => {
    setRefreshKey((k) => k + 1)
  }, [])

  useEffect(() => {
    const timer = setInterval(() => {
      setNow(clock())
    }, CLOCK_MS)
    return () => {
      clearInterval(timer)
    }
  }, [clock])

  // The view: fetched on mount and on every `refresh`; only the newest reply lands.
  useEffect(() => {
    if (client === null) return
    let live = true
    void client.getSourcesView({}).then((reply) => {
      if (!live) return
      if (reply.ok) {
        rootErrorStore(client).know(reply.value.sources)
        setView(reply.value)
        setNow(clock())
      } else if (reply.error.kind !== 'cancelled') {
        setNotice(errorText(reply.error, []))
      }
    })
    return () => {
      live = false
    }
  }, [client, refreshKey, clock])

  // The scan events, and a scan already running when the screen mounts.
  useEffect(() => {
    if (client === null) return
    let live = true
    let heard = false
    const stop = client.subscribe((event) => {
      switch (event.kind) {
        case 'scan-started':
          heard = true
          setScan({ running: true, progress: new Map() })
          setRescanAllAsked(false)
          setRescanning((was) => new Set([...was].filter((id) => !event.sourceIds.includes(id))))
          refresh()
          return
        case 'scan-progress':
          setScan((was) => ({ running: true, progress: new Map(was.progress).set(event.progress.sourceId, event.progress) }))
          return
        case 'scan-finished':
          heard = true
          setScan(IDLE)
          setRescanAllAsked(false)
          setRescanning(new Set())
          if (event.outcome === 'failed' && event.error !== undefined) setNotice(errorText(event.error, []))
          refresh()
          return
        case 'sources-changed':
        case 'index-changed':
          setCopyProgress(null)
          refresh()
          return
        case 'copy-progress':
          setCopyError(null)
          setCopyProgress({ bytesDone: event.bytesDone, bytesTotal: event.bytesTotal })
          return
        case 'copy-failed':
          setCopyProgress(null)
          setCopyError(event.why)
          refresh()
          return
        default:
          return
      }
    })
    void client.getScanStatus({}).then((reply) => {
      if (!live || heard || !reply.ok || reply.value === null) return
      setScan({ running: true, progress: new Map(reply.value.progress.map((p) => [p.sourceId, p])) })
    })
    return () => {
      live = false
      stop()
    }
  }, [client, refresh])

  const sources = view?.sources ?? []

  const fail = (error: ApiError): void => {
    if (error.kind === 'cancelled') return
    setNotice(errorText(error, sources))
    if (error.kind === 'not-found') refresh()
  }

  const addFolder = async (): Promise<void> => {
    if (client === null) return
    setNotice(null)
    let picked: string | null
    try {
      picked = await pickFolder()
    } catch (thrown) {
      setNotice(`The folder picker failed: ${thrown instanceof Error ? thrown.message : String(thrown)}`)
      return
    }
    if (picked === null) return
    setAdding(true)
    const reply = await client.addSource({ rootPath: absPath(picked), label: null })
    setAdding(false)
    if (!reply.ok) fail(reply.error)
    else refresh()
  }

  const rescan = async (sourceIds: readonly SourceId[] | null): Promise<void> => {
    if (client === null) return
    setNotice(null)
    if (sourceIds === null) setRescanAllAsked(true)
    else setRescanning((was) => new Set([...was, ...sourceIds]))
    const reply = await client.rescanSources({ sourceIds, mode: 'incremental' })
    if (!reply.ok) {
      setRescanAllAsked(false)
      setRescanning(new Set())
      fail(reply.error)
    }
  }

  const commitLabel = async (sourceId: SourceId, label: string): Promise<void> => {
    if (client === null) return
    setEditingId(null)
    const before = sources.find((s) => s.id === sourceId)
    if (before?.label === label) return
    // Show the new label at once; the reply, or the refetch after it, settles it.
    setView((was) => (was === null ? was : { ...was, sources: was.sources.map((s) => (s.id === sourceId ? { ...s, label } : s)) }))
    const reply = await client.relabelSource({ sourceId, label })
    if (!reply.ok) fail(reply.error)
    refresh()
  }

  const remove = async (sourceId: SourceId): Promise<void> => {
    if (client === null) return
    setNotice(null)
    const reply = await client.removeSource({ sourceId, deleteStoredCopy: false })
    if (!reply.ok) fail(reply.error)
    refresh()
  }

  const anyScanning = scan.running || sources.some((s) => s.status === 'scanning')

  return (
    <div className="flex min-h-full flex-col bg-rx-bar px-6 pt-6 pb-5" data-testid="screen-sources">
      <header className="px-1">
        <h1 className="font-sans text-h1 text-rx-fg">Sources</h1>
        <p className="mt-1 font-sans text-body text-rx-dim">{SOURCES_SUBTITLE}</p>
        <div className="mt-4 flex gap-[var(--rx-space-md)]" data-testid="sources-actions">
          <Button leadingIcon="+" loading={adding} disabled={client === null} onClick={() => void addFolder()}>
            Add folder
          </Button>
          <Button loading={rescanAllAsked || anyScanning} disabled={client === null || sources.length === 0} onClick={() => void rescan(null)}>
            Rescan all
          </Button>
        </div>
      </header>

      <div className="mt-5">
        <SourcesTable
          sources={sources}
          editingSourceId={editingId}
          loading={client !== null && view === null}
          error={notice}
          onStartEditLabel={(id) => {
            setNotice(null)
            setEditingId(id)
          }}
          onCommitLabel={(id, label) => void commitLabel(id, label)}
          onCancelEditLabel={() => {
            setEditingId(null)
          }}
          onRescanSource={(id) => void rescan([id])}
          onRemoveSource={(id) => void remove(id)}
          progress={scan.progress}
          rootErrors={rootErrors}
          rescanning={rescanning}
          storedCopyBytesBySource={view?.storedCopyBytesBySource ?? {}}
          now={now}
        />
      </div>

      <StoragePanel
        // No write before the saved policy arrives: a write now would send the empty fallback list.
        client={view === null ? null : client}
        keepCopy={view?.storagePolicy.keepCopy ?? false}
        excludePatterns={view?.storagePolicy.excludePatterns ?? []}
        estimatedCopyBytes={view?.storagePolicy.estimatedCopyBytes ?? 0}
        storedCopyBytes={view?.storagePolicy.storedCopyBytes ?? 0}
        copyProgress={copyProgress}
        copyError={copyError}
        revision={refreshKey}
        onSaved={() => {
          setCopyError(null)
          refresh()
        }}
      />

      {/* Once the table above is in, so the panel does not move after it is shown. */}
      <SharingPanel host={shareHost} clock={clock} focus={showSharing && view !== null} />

      <footer className="mt-auto flex flex-wrap items-center gap-x-3 px-1 pt-10 font-sans text-body text-rx-dim">
        <span data-testid="sources-footer">{SOURCES_FOOTER}</span>
        <About />
      </footer>
    </div>
  )
}
