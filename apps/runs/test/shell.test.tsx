// @vitest-environment jsdom
// The shell, its routes and the top bar. The real check is `node scripts/app-check.mjs shell`
// against the built Windows app; these cover the parts in jsdom, and the reader's interim
// `getSourcesView` and `sources-changed` over the package's fictional Codex fixture.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { nodeFileAccess } from 'agent-logs/node'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ReaderClient, ReaderEvent, Reply, ReplyMeta, ScanId, ScanStatus, SourcesView } from '../src/reader/api'
import { ReaderService } from '../src/reader/service'
import type { SourceFolder } from '../src/reader/bridge'
import { sourceOfFolder } from '../src/reader/sources'
import type { SourcesPort } from '../src/reader/service'
import { APP_NAME } from '../src/app-name'
import { breadcrumbsFor, ComingScreen, hashOf, parseHash, rangeTabsActive, SCREENS, START_ROUTE } from '../src/routes'
import type { Route } from '../src/routes'
import { AppShell } from '../src/shell/app-shell'
import { sourceDot } from '../src/shell/source-status'

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanup()
  for (const c of cleanups.splice(0)) c()
})

const ROUTES: Readonly<Record<(typeof SCREENS)[number], Route>> = {
  index: { screen: 'index' },
  project: { screen: 'project', projectId: 'p/1 x' },
  record: { screen: 'record', runId: 'r-1' },
  compare: { screen: 'compare' },
  sources: { screen: 'sources' },
}

describe('routes', () => {
  it('name the app by its current name on the Sources placeholder', () => {
    render(<ComingScreen screen="sources" />)
    expect(screen.getByText(/^The folders /).textContent).toContain(`The folders ${APP_NAME} reads,`)
  })

  it('give each of the five screens a hash that reads back to it', () => {
    expect(SCREENS.map((s) => hashOf(ROUTES[s]))).toEqual(['#/', '#/project/p%2F1%20x', '#/run/r-1', '#/compare', '#/sources'])
    for (const s of SCREENS) expect(parseHash(hashOf(ROUTES[s]))).toEqual(ROUTES[s])
  })

  it('open the Index on an empty or unknown hash', () => {
    expect(START_ROUTE).toEqual({ screen: 'index' })
    for (const hash of ['', '#', '#/nope', '#/project/', '#/run', '#/compare/x/y', '#/project/a/b', 'sources']) {
      expect(parseHash(hash)).toEqual(START_ROUTE)
    }
    expect(parseHash('#/gallery')).toEqual({ screen: 'gallery' })
    expect(parseHash('#/type-sheet')).toEqual({ screen: 'type-sheet' })
    expect(parseHash('#/canvas-bench')).toEqual({ screen: 'canvas-bench' })
  })

  it('make range tabs live on Index and Project only', () => {
    expect(SCREENS.filter((s) => rangeTabsActive(ROUTES[s]))).toEqual(['index', 'project'])
  })

  it('build the breadcrumb, with no leading > or <', () => {
    const labels = (s: (typeof SCREENS)[number]) => breadcrumbsFor(ROUTES[s], () => undefined).map((b) => b.label)
    expect(labels('index')).toEqual(['All projects'])
    expect(labels('project')).toEqual(['All projects', 'Project'])
    expect(labels('record')).toEqual(['All projects', 'Project', 'Run'])
    expect(labels('compare')).toEqual(['All projects', 'Compare periods'])
    expect(labels('sources')).toEqual(['All projects', 'Sources'])
    for (const s of SCREENS) {
      const crumbs = breadcrumbsFor(ROUTES[s], () => undefined)
      for (const c of crumbs) expect(c.label).not.toMatch(/^[<>‹›]/)
      // The leaf is where you are; it links nowhere.
      expect(crumbs.at(-1)?.onClick).toBeUndefined()
    }
    expect(breadcrumbsFor(ROUTES.index, () => undefined)[0]?.onClick).toBeUndefined()
  })
})

describe('the source dot', () => {
  it('shows during a scan, then the worst status, and nothing when all is ok', () => {
    expect(sourceDot([], false)).toBeNull()
    expect(sourceDot([{ status: 'ok' }], false)).toBeNull()
    expect(sourceDot([{ status: 'ok' }], true)).toBe('scanning')
    expect(sourceDot([{ status: 'scanning' }], false)).toBe('scanning')
    expect(sourceDot([{ status: 'warning' }, { status: 'ok' }], false)).toBe('warning')
    expect(sourceDot([{ status: 'warning' }, { status: 'error' }], false)).toBe('error')
    expect(sourceDot([{ status: 'error' }], true)).toBe('scanning')
  })
})

// ---------------------------------------------------------------------------------------------
// The shell over a scripted client: what the top bar shows as events arrive.

const META: ReplyMeta = { indexVersion: 0, scanning: false, elapsed: 0 as ReplyMeta['elapsed'] }

function sourcesViewOf(labels: readonly string[], status: 'ok' | 'warning' | 'error' = 'ok'): SourcesView {
  const folders = labels.map((label, i) => ({ ...sourceOfFolder({ path: `C:\\fixture\\${String(i)}`, runner: 'codex' }), label, status }))
  return {
    sourceLabelCount: new Set(labels).size,
    sources: folders,
    storedCopyBytesBySource: {},
    storagePolicy: { keepCopy: false, excludePatterns: [], estimatedCopyBytes: 0, storedCopyBytes: 0 },
  }
}

interface Scripted {
  readonly client: ReaderClient
  view: SourcesView
  status: ScanStatus | null
  emit(event: ReaderEvent): void
  readonly asked: { sourcesView: number }
}

function scriptedClient(): Scripted {
  const handlers = new Set<(event: ReaderEvent) => void>()
  const ok = <T,>(value: T): Promise<Reply<T>> => Promise.resolve({ ok: true, value, meta: META })
  const unbuilt = (): Promise<never> => Promise.reject(new Error('not used by the shell'))
  const scripted: Scripted = {
    view: sourcesViewOf([]),
    status: null,
    asked: { sourcesView: 0 },
    emit(event) {
      for (const h of [...handlers]) h(event)
    },
    client: {
      getSourcesView: () => {
        scripted.asked.sourcesView += 1
        return ok(scripted.view)
      },
      getScanStatus: () => ok(scripted.status),
      subscribe(handler) {
        handlers.add(handler)
        return () => handlers.delete(handler)
      },
      getIndexView: unbuilt,
      search: unbuilt,
      getProjectView: unbuilt,
      getProjectTrends: unbuilt,
      getDeliveryView: unbuilt,
      getDeliveryList: unbuilt,
      getRecordView: unbuilt,
      getRecordSteps: unbuilt,
      getStepDetail: unbuilt,
      getShareSummary: unbuilt,
      getCompareView: unbuilt,
      addSource: unbuilt,
      relabelSource: unbuilt,
      removeSource: unbuilt,
      rescanSources: unbuilt,
      cancelScan: unbuilt,
      previewStoragePolicy: unbuilt,
      setStoragePolicy: unbuilt,
    },
  }
  return scripted
}

function Harness({ route, client, onNavigate }: { readonly route: Route; readonly client: ReaderClient | null; readonly onNavigate?: (r: Route) => void }) {
  return (
    <AppShell appName="Telltale" route={route} navigate={onNavigate ?? (() => undefined)} client={client}>
      <div data-testid="screen-body" />
    </AppShell>
  )
}

const flush = () => act(() => Promise.resolve())
const SCAN = 'scan-1' as ScanId
const sourcesButton = () => within(screen.getByTestId('topbar-sources')).getByRole('button')

describe('the shell', () => {
  beforeEach(() => {
    window.location.hash = ''
  })

  it('frames a screen under one banner: name, breadcrumb, search, range tabs and Sources (n)', async () => {
    const s = scriptedClient()
    s.view = sourcesViewOf(['dana-mbp', 'dana-mbp', 'ci-vm-02'])
    render(<Harness route={{ screen: 'index' }} client={s.client} />)
    await flush()

    const banner = screen.getByRole('banner')
    expect(screen.getAllByRole('banner')).toHaveLength(1)
    expect(within(banner).getByTestId('app-name').textContent).toBe('Telltale')
    expect(within(banner).getByRole('navigation', { name: 'Breadcrumb' }).textContent).toBe('All projects')
    expect(within(banner).getByTestId('topbar-search').textContent).toBe('Ctrl+KSearch runs, files, tools')
    expect(within(banner).getAllByRole('tab').map((t) => t.textContent)).toEqual(['24h', '7d', '30d', 'All'])
    // Three sources, two labels: `Sources (n)` counts labels.
    expect(sourcesButton().textContent).toBe('Sources (2)')
    expect(screen.getByTestId('topbar-sources').dataset['dot']).toBe('')
    // Nothing sits between the banner and the screen.
    expect(banner.nextElementSibling?.tagName).toBe('MAIN')
    expect(banner.previousElementSibling).toBeNull()
  })

  it('dims the range tabs off Index and Project, and keeps the chosen range', async () => {
    const user = userEvent.setup()
    const s = scriptedClient()
    const { rerender } = render(<Harness route={{ screen: 'project', projectId: 'p1' }} client={s.client} />)
    await flush()
    const tabs = () => screen.getAllByRole('tab')
    expect(tabs().every((t) => !t.hasAttribute('disabled'))).toBe(true)
    await user.click(screen.getByRole('tab', { name: '7d' }))
    expect(screen.getByRole('tab', { name: '7d' }).getAttribute('aria-selected')).toBe('true')

    for (const route of [{ screen: 'record', runId: 'r' }, { screen: 'compare' }, { screen: 'sources' }] as const) {
      rerender(<Harness route={route} client={s.client} />)
      expect(tabs().every((t) => t.hasAttribute('disabled'))).toBe(true)
      expect(screen.getByTestId('topbar-range').dataset['active']).toBe('false')
      // Dimmed, still showing the range in force.
      expect(screen.getByRole('tab', { name: '7d' }).getAttribute('aria-selected')).toBe('true')
    }
  })

  it('shows the dot while a scan runs and clears it when the scan finishes', async () => {
    const s = scriptedClient()
    s.view = sourcesViewOf(['dana-mbp'])
    render(<Harness route={{ screen: 'sources' }} client={s.client} />)
    await flush()
    const holder = screen.getByTestId('topbar-sources')
    expect(holder.dataset['dot']).toBe('')

    const before = s.asked.sourcesView
    act(() => {
      s.emit({ kind: 'scan-started', scanId: SCAN, sourceIds: s.view.sources.map((x) => x.id), mode: 'incremental' })
    })
    await flush()
    expect(holder.dataset['dot']).toBe('scanning')
    expect(holder.querySelector('[data-slot="source-dot"]')).not.toBeNull()
    expect(sourcesButton().getAttribute('aria-label')).toBe('Sources (1), scanning')

    s.view = sourcesViewOf(['dana-mbp', 'fixture'])
    act(() => {
      s.emit({ kind: 'scan-finished', scanId: SCAN, outcome: 'done', elapsed: 12 as ReplyMeta['elapsed'], indexVersion: 1 })
    })
    await flush()
    expect(holder.dataset['dot']).toBe('')
    expect(holder.querySelector('[data-slot="source-dot"]')).toBeNull()
    expect(sourcesButton().textContent).toBe('Sources (2)')
    // Each scan event asked for the view again.
    expect(s.asked.sourcesView).toBe(before + 2)
  })

  it('picks up a scan already running when it mounts, and keeps a warning after it', async () => {
    const s = scriptedClient()
    s.view = sourcesViewOf(['a'], 'warning')
    s.status = { scanId: SCAN, mode: 'full', startedAt: 0 as ScanStatus['startedAt'], progress: [] }
    render(<Harness route={{ screen: 'sources' }} client={s.client} />)
    await flush()
    expect(screen.getByTestId('topbar-sources').dataset['dot']).toBe('scanning')
    act(() => {
      s.emit({ kind: 'scan-finished', scanId: SCAN, outcome: 'done', elapsed: 1 as ReplyMeta['elapsed'], indexVersion: 1 })
    })
    await flush()
    expect(screen.getByTestId('topbar-sources').dataset['dot']).toBe('warning')
  })

  it('refetches on sources-changed', async () => {
    const s = scriptedClient()
    render(<Harness route={{ screen: 'sources' }} client={s.client} />)
    await flush()
    expect(sourcesButton().textContent).toBe('Sources (0)')
    s.view = sourcesViewOf(['x', 'y', 'z'])
    act(() => {
      s.emit({ kind: 'sources-changed' })
    })
    await flush()
    expect(sourcesButton().textContent).toBe('Sources (3)')
  })

  it('moves the window by its bar on a Mac, whose window buttons sit in it, and not on Windows', () => {
    const bar = (userAgent: string): HTMLElement => {
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent)
      cleanup()
      render(<AppShell appName="Telltale" route={ROUTES.index} navigate={() => undefined} client={null}>x</AppShell>)
      return screen.getByRole('banner')
    }
    cleanups.push(() => { vi.restoreAllMocks() })
    expect(bar('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)').getAttribute('data-tauri-drag-region')).toBe('deep')
    expect(bar('Mozilla/5.0 (Windows NT 10.0; Win64; x64)').hasAttribute('data-tauri-drag-region')).toBe(false)
  })

  it('shows Sources (0) with no reader, and never blocks the screen', () => {
    render(<Harness route={{ screen: 'index' }} client={null} />)
    expect(sourcesButton().textContent).toBe('Sources (0)')
    expect(screen.getByTestId('screen-body')).toBeTruthy()
  })

  it('navigates from the breadcrumb, the Sources button, Esc and the Esc key', async () => {
    const user = userEvent.setup()
    const went: Route[] = []
    const s = scriptedClient()
    const { rerender } = render(<Harness route={{ screen: 'compare' }} client={s.client} onNavigate={(r) => went.push(r)} />)
    await user.click(screen.getByRole('button', { name: 'All projects' }))
    await user.click(sourcesButton())
    expect(went).toEqual([{ screen: 'index' }, { screen: 'sources' }])
    // Esc shows on Project only.
    expect(screen.queryByTestId('topbar-esc')).toBeNull()

    rerender(<Harness route={{ screen: 'project', projectId: 'p1' }} client={s.client} onNavigate={(r) => went.push(r)} />)
    await user.click(screen.getByRole('button', { name: 'Back to all projects' }))
    await user.keyboard('{Escape}')
    expect(went.slice(2)).toEqual([{ screen: 'index' }, { screen: 'index' }])
  })

  it('marks the Sources button active on the Sources route', async () => {
    const s = scriptedClient()
    const { rerender } = render(<Harness route={{ screen: 'index' }} client={s.client} />)
    await flush()
    expect(sourcesButton().dataset['active']).toBe('false')
    rerender(<Harness route={{ screen: 'sources' }} client={s.client} />)
    expect(sourcesButton().dataset['active']).toBe('true')
  })
})

// ---------------------------------------------------------------------------------------------
// The reader's getSourcesView over real files, as the top bar reads it.

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'packages', 'agent-logs', 'fixtures', 'runs', 'codex')
const CODEX_ROOT_ID = '00000000-0000-4000-8000-0000000000d1'

function codexSource(): string {
  const root = mkdtempSync(join(tmpdir(), 'runs-shell-'))
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true })
  })
  const day = join(root, '2026', '11', '20')
  mkdirSync(day, { recursive: true })
  const name = `rollout-2026-11-20T10-00-00-${CODEX_ROOT_ID}.jsonl`
  writeFileSync(join(day, name), readFileSync(join(FIXTURES, '2026', '11', '20', name)))
  return root
}

function sourcesPort(): SourcesPort {
  let open: readonly SourceFolder[] = []
  let config = new Uint8Array(0)
  return {
    config: {
      read: () => Promise.resolve(config.slice()),
      write: (bytes) => {
        config = new Uint8Array(bytes)
        return Promise.resolve()
      },
    },
    opened: () => Promise.resolve(open),
    onOpened: () => undefined,
    openFolder: (path, runner) => {
      if (!open.some((f) => f.path === path)) open = [...open, { path, runner }]
      return Promise.resolve(open)
    },
    closeFolder: (path) => {
      open = open.filter((f) => f.path !== path)
      return Promise.resolve(open)
    },
    defaults: () => Promise.resolve({ machineName: null, roots: [] }),
  }
}

describe('the reader for the top bar', () => {
  it('answers getSourcesView, marks a source scanning during its scan, and says when sources change', async () => {
    const events: ReaderEvent[] = []
    const service = new ReaderService({
      files: () => nodeFileAccess(),
      host: { gitCommonDir: () => Promise.resolve(null), agySummaries: () => Promise.resolve([]) },
      store: { read: () => Promise.resolve(new Uint8Array(0)), write: () => Promise.resolve() },
      emit: (event) => events.push(event),
      note: () => undefined,
      clock: () => performance.now(),
      now: () => Date.now(),
      sources: sourcesPort(),
    })
    const ask = async (): Promise<SourcesView> => {
      const reply = await service.handle(1, 'getSourcesView', {})
      if (!reply.ok) throw new Error(JSON.stringify(reply.error))
      return reply.result as SourcesView
    }

    expect(await ask()).toMatchObject({ sourceLabelCount: 0, sources: [] })
    const root = codexSource()
    const during: { view: SourcesView | null } = { view: null }
    const watching = new Promise<void>((done) => {
      const first = events.length
      const poll = (): void => {
        if (events.slice(first).some((e) => e.kind === 'scan-started')) {
          void ask().then((v) => {
            during.view = v
            done()
          })
        } else setTimeout(poll, 0)
      }
      poll()
    })
    const added = await service.handle(2, 'addSource', { rootPath: root, label: 'fixture' })
    if (!added.ok) throw new Error(JSON.stringify(added.error))
    expect(events.map((e) => e.kind)).toContain('sources-changed')
    await watching
    await service.idle()

    expect(during.view?.sources.map((s) => s.status)).toEqual(['scanning'])
    const after = await ask()
    expect(after.sourceLabelCount).toBe(1)
    expect(after.sources.map((s) => [s.label, s.status])).toEqual([['fixture', 'ok']])
    expect(after.storagePolicy.keepCopy).toBe(false)
    expect(events.map((e) => e.kind)).toEqual(expect.arrayContaining(['sources-changed', 'scan-started', 'scan-finished']))
  })
})
