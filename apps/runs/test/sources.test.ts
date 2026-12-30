// Sources: the id rule, the saved config, the focus rule, and the four calls end to
// end through the worker's code, the bridge and `readerClient` over a Node `MessageChannel`,
// as `reader.test.ts` runs them. The folders are the package's fictional fixture runs,
// copied to a temp folder; Rust is a stand-in over Node's fs that opens folders as
// `add_source_folder` does and keeps the config bytes in memory.

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { absPath, copyPlanOf, CopyStore, instant, runId, scanIndexSnapshotOf } from 'agent-logs'
import type { AbsPath, AgySummaryRow, FileStat, SourceId, StorageDisk } from 'agent-logs'
import { nodeStorageDisk } from 'agent-logs/node'
import { canonicalOf, readShareSummary } from 'run-share'
import { afterEach, describe, expect, it } from 'vitest'

import type { ReaderClient, ReaderEvent, SourcesView } from '../src/reader/api'
import type { ListedEntry, Port, ReaderHostServices, SourceFolder } from '../src/reader/bridge'
import { asDefaults, serveBridge } from '../src/reader/bridge'
import { readerClient } from '../src/reader/client'
import type { ReaderNote, ReaderService, WslReaderPort } from '../src/reader/service'
import { NO_NODE_EXIT } from '../src/reader/service'
import type { DefaultRoot, SourcesConfig } from '../src/reader/sources'
import {
  checkLabel,
  conflictOf,
  defaultLabelOf,
  EMPTY_CONFIG,
  encodeSourcesConfig,
  FOCUS_RESCAN_AFTER_MS,
  focusRescanDue,
  isRecoveredHistory,
  isWithin,
  NO_FOLDER,
  normalizedRoot,
  readSourcesConfig,
  runnerOfRoot,
  sourceIdOf,
  statusOf,
  watchFocus,
  withSource,
} from '../src/reader/sources'
import { defaultRootsOf, RoutedScanHost, tauriServices } from '../src/reader/tauri-services'
import { runReaderWorker } from '../src/reader/worker-main'
import { workerTransport } from '../src/reader/worker-transport'
import { NO_WSL_READER } from '../src/reader/wsl-job'

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'packages', 'agent-logs', 'fixtures', 'runs')
const REPO = '/home/dev/projects/example-app'
const MACHINE = 'devbox'
const AGY_ROWS: readonly AgySummaryRow[] = [
  { conversationId: '00000000-0000-4000-8000-0000000000e1', workspaceUris: [`file://${REPO}`], parentConversationId: '', nestingDepth: 0, agentName: '' },
]

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

/* ------------------------------------------------------------ pure rules -- */

describe('SourceId', () => {
  it('is the same for every spelling of one folder, and stable across calls', () => {
    const a = sourceIdOf('\\\\wsl.localhost\\Ubuntu\\home\\dev\\.claude\\projects')
    expect(sourceIdOf('\\\\wsl$\\ubuntu\\home\\dev\\.claude\\projects\\')).toBe(a)
    expect(sourceIdOf('//wsl.localhost/Ubuntu/home/dev/.claude/projects')).toBe(a)
    expect(sourceIdOf('\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\dev\\.claude\\projects')).toBe(a)
    expect(sourceIdOf('C:\\Users\\Dev\\Logs')).toBe(sourceIdOf('c:/users/dev/logs/'))
    expect(sourceIdOf('/home/dev/logs/')).toBe(sourceIdOf('/home/dev//logs'))
    expect(a).toMatch(/^src-[0-9a-f]{16}$/)
  })

  it('differs between folders, and a POSIX path keeps its case', () => {
    const ids = new Set(
      ['/home/dev/logs', '/home/dev/Logs', '/home/dev/logs2', 'C:\\logs', '\\\\wsl.localhost\\Ubuntu\\home\\dev\\Logs', '\\\\wsl.localhost\\Ubuntu\\home\\dev\\logs'].map(sourceIdOf),
    )
    expect(ids.size).toBe(6)
  })

  it('normalizes without reading a disk', () => {
    expect(normalizedRoot('\\\\WSL$\\Ubuntu\\Home\\dev\\')).toBe('\\\\wsl.localhost\\ubuntu\\Home\\dev')
    expect(normalizedRoot('C:\\')).toBe('c:\\')
    expect(isWithin(normalizedRoot('/a/b/c'), normalizedRoot('/a/b'))).toBe(true)
    expect(isWithin(normalizedRoot('/a/bc'), normalizedRoot('/a/b'))).toBe(false)
    expect(isWithin(normalizedRoot('C:\\A\\b'), normalizedRoot('c:\\a'))).toBe(true)
  })
})

describe('the sources config', () => {
  const add = (config: SourcesConfig, path: string, label = MACHINE): SourcesConfig => {
    const next = withSource(config, { rootPath: absPath(path), runner: runnerOfRoot(path), label, host: null }, 1)
    if (!next.ok) throw new Error(JSON.stringify(next.error))
    return next.value.config
  }

  it('finds the same root, a root inside one, and a root holding one', () => {
    const config = add(EMPTY_CONFIG, '/home/dev/.codex/sessions')
    const id = sourceIdOf('/home/dev/.codex/sessions')
    expect(conflictOf(config, '/home/dev/.codex/sessions/')).toEqual({ kind: 'source-exists', sourceId: id })
    expect(conflictOf(config, '/home/dev/.codex/sessions/2026')).toEqual({ kind: 'source-overlaps', sourceId: id, path: '/home/dev/.codex/sessions' })
    expect(conflictOf(config, '/home/dev/.codex')).toMatchObject({ kind: 'source-overlaps', sourceId: id })
    expect(conflictOf(config, '/home/dev/.codex/sessions-old')).toBeNull()
  })

  it('carries older WSL removals into the current format', () => {
    const wslId = sourceIdOf('//wsl.localhost/Example/logs')
    const localId = sourceIdOf('C:/Example/logs')
    const old = { ...EMPTY_CONFIG, removedWslSources: [wslId, localId], removedSources: [localId] }
    const read = readSourcesConfig(encodeSourcesConfig(old))
    expect(read).toMatchObject({ state: 'loaded', config: { removedSources: [localId, wslId] } })
    if (read.state !== 'loaded') throw new Error('fixture config missing')
    expect(readSourcesConfig(encodeSourcesConfig(read.config))).toEqual(read)
  })

  it('survives its own bytes, works ids out again, and drops entries that fail their check', () => {
    const config = add(add(EMPTY_CONFIG, '/home/dev/.claude/projects'), '/srv/team-export', 'team')
    const back = readSourcesConfig(encodeSourcesConfig(config))
    expect(back).toEqual({ state: 'loaded', config, dropped: 0 })

    const tampered = JSON.parse(new TextDecoder().decode(encodeSourcesConfig(config))) as { sources: Record<string, unknown>[] }
    tampered.sources[0] = { ...tampered.sources[0], id: 'src-forged' }
    tampered.sources.push({ rootPath: 'relative/path', runner: 'codex', label: 'x' }, { rootPath: '/ok', runner: 'codex', label: ' padded' })
    const read = readSourcesConfig(new TextEncoder().encode(JSON.stringify({ format: 1, sources: tampered.sources })))
    expect(read.state === 'loaded' ? read.config.sources.map((s) => s.id) : []).toEqual(config.sources.map((s) => s.id))
    expect(read.state === 'loaded' ? read.dropped : -1).toBe(2)

    expect(readSourcesConfig(new Uint8Array(0))).toEqual({ state: 'none' })
    expect(readSourcesConfig(new TextEncoder().encode('{"format":9}'))).toEqual({ state: 'unreadable' })
    expect(readSourcesConfig(new TextEncoder().encode('not json'))).toEqual({ state: 'unreadable' })
  })

  it('names a runner by its default root, labels a local folder with the machine name, and checks labels', () => {
    expect(runnerOfRoot('\\\\wsl.localhost\\Ubuntu\\home\\dev\\.claude\\projects')).toBe('claude_code')
    expect(runnerOfRoot('/home/dev/.codex/sessions/')).toBe('codex')
    expect(runnerOfRoot('/home/dev/.gemini/antigravity-cli')).toBe('agy')
    expect(runnerOfRoot('/srv/team-export')).toBe('mixed')
    expect(defaultLabelOf('\\\\wsl.localhost\\Ubuntu\\home\\dev\\.codex\\sessions', MACHINE)).toBe(MACHINE)
    expect(defaultLabelOf('D:\\exports\\laptop', MACHINE)).toBe(MACHINE)
    expect(defaultLabelOf('\\\\nas\\share\\dana-mbp', MACHINE)).toBe('dana-mbp')
    expect(defaultLabelOf('/srv/team-export', null)).toBe('team-export')
    expect(checkLabel('studio', 'label')).toEqual({ ok: true, value: 'studio' })
    expect(checkLabel('  ', 'label')).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'label' } })
    expect(checkLabel(' studio', 'label')).toMatchObject({ ok: false, error: { kind: 'invalid-request' } })
  })

  it('takes the default roots of running distros only, the default distro first', () => {
    const roots = defaultRootsOf([
      { distro: 'Other', home: '/home/o', isDefault: false, running: true, roots: [{ runner: 'codex', path: absPath('\\\\wsl.localhost\\Other\\home\\o\\.codex\\sessions'), exists: true }] },
      { distro: 'Stopped', home: null, isDefault: false, running: false, roots: [{ runner: 'codex', path: absPath('\\\\wsl.localhost\\Stopped\\x\\y'), exists: true }] },
      {
        distro: 'Main',
        home: '/home/dev',
        isDefault: true,
        running: true,
        roots: [
          { runner: 'claude_code', path: absPath('\\\\wsl.localhost\\Main\\home\\dev\\.claude\\projects'), exists: true },
          { runner: 'agy', path: absPath('\\\\wsl.localhost\\Main\\home\\dev\\.gemini\\antigravity-cli'), exists: false },
        ],
      },
    ])
    expect(roots.map((r) => [r.runner, r.host])).toEqual([
      ['claude_code', { kind: 'wsl', distro: 'Main', home: '/home/dev' }],
      ['codex', { kind: 'wsl', distro: 'Other', home: '/home/o' }],
    ])
  })

  it('status: scanning, then error for a failed root, then warning, then ok', () => {
    const clean = { malformedLineCount: 0, unreadableFileCount: 0, hasRecoveredHistory: false }
    expect(statusOf(clean, { unreadableFileCount: 0, rootError: 'not-found' }, true)).toBe('scanning')
    expect(statusOf(clean, { unreadableFileCount: 0, rootError: 'not-found' }, false)).toBe('error')
    expect(statusOf({ ...clean, malformedLineCount: 2 }, { unreadableFileCount: 0, rootError: null }, false)).toBe('warning')
    expect(statusOf({ ...clean, hasRecoveredHistory: true }, { unreadableFileCount: 0, rootError: null }, false)).toBe('warning')
    expect(statusOf(clean, { unreadableFileCount: 0, rootError: null }, false)).toBe('ok')
  })
})

describe('recovered history', () => {
  it('flags any `.almanac/<name>-recovered` folder, by either slash, and nothing else', () => {
    expect(isRecoveredHistory('/home/dev/.almanac/wickmere-recovered/projects')).toBe(true)
    expect(isRecoveredHistory('\\\\wsl.localhost\\Ubuntu\\home\\dev\\.almanac\\Other-Recovered')).toBe(true)
    expect(isRecoveredHistory('/home/dev/.almanac/recovered')).toBe(false)
    expect(isRecoveredHistory('/home/dev/almanac/wickmere-recovered')).toBe(false)
    expect(isRecoveredHistory('/home/dev/.claude/projects')).toBe(false)
  })
})

describe('the focus rule', () => {
  const T = Date.parse('2026-12-01T09:00:00Z')

  it('is due five minutes or more after the last scan finished, never sooner or mid-scan', () => {
    expect(focusRescanDue({ now: T + FOCUS_RESCAN_AFTER_MS - 1, lastScanFinishedAt: T, scanning: false })).toBe(false)
    expect(focusRescanDue({ now: T + FOCUS_RESCAN_AFTER_MS, lastScanFinishedAt: T, scanning: false })).toBe(true)
    expect(focusRescanDue({ now: T + 60 * 60_000, lastScanFinishedAt: T, scanning: true })).toBe(false)
    expect(focusRescanDue({ now: T, lastScanFinishedAt: null, scanning: false })).toBe(true)
  })

  it('watchFocus asks for one incremental rescan of every source on a late focus, with an injected clock', async () => {
    let now = T
    const asked: unknown[] = []
    let hear: (event: ReaderEvent) => void = () => undefined
    let onFocus: () => void = () => undefined
    const client: Pick<ReaderClient, 'subscribe' | 'rescanSources'> = {
      subscribe: (handler) => {
        hear = handler
        return () => undefined
      },
      rescanSources: (params) => {
        asked.push(params)
        return Promise.resolve({ ok: true, value: { scanId: 'scan-1' as never, sourceIds: [] }, meta: { indexVersion: 0, scanning: true, elapsed: 0 as never } })
      },
    }
    const stop = watchFocus(client, { addEventListener: (_t, h) => (onFocus = h), removeEventListener: () => undefined }, () => now)

    hear({ kind: 'scan-started', scanId: 'scan-0' as never, sourceIds: [], mode: 'full' })
    onFocus()
    expect(asked).toHaveLength(0)
    hear({ kind: 'scan-finished', scanId: 'scan-0' as never, outcome: 'done', elapsed: 0 as never, indexVersion: 1 })
    now = T + 4 * 60_000
    onFocus()
    expect(asked).toHaveLength(0)
    now = T + 5 * 60_000
    onFocus()
    onFocus()
    expect(asked).toEqual([{ sourceIds: null, mode: 'incremental' }])
    await Promise.resolve()
    stop()
  })
})

/* ---------------------------------------------------- the calls, end to end -- */

function* filesUnder(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* filesUnder(path)
    else yield path
  }
}

/** The fixture runs in a temp home: three default roots and a fixture export folder. */
function home(): { readonly root: string; readonly defaults: readonly DefaultRoot[]; readonly fixture: string } {
  const root = mkdtempSync(join(tmpdir(), 'runs-sources-'))
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true })
  })
  /** Copies a fixture tree; `rename` gives its sessions other ids, so a copy holds runs of its own. */
  const place = (from: string, to: string, rename: (text: string) => string = (t) => t): void => {
    for (const path of filesUnder(join(FIXTURES, from))) {
      const target = join(root, to, rename(relative(join(FIXTURES, from), path)))
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, rename(readFileSync(path, 'utf8')))
    }
  }
  place('claude', '.claude/projects')
  place('codex', '.codex/sessions')
  place('agy', '.gemini/antigravity-cli')
  place('codex', 'exports/team', (t) => t.replaceAll('-0000000000d', '-0000000000f'))
  return {
    root,
    fixture: join(root, 'exports', 'team'),
    defaults: [
      { path: join(root, '.claude', 'projects'), runner: 'claude_code', host: null },
      { path: join(root, '.codex', 'sessions'), runner: 'codex', host: null },
      { path: join(root, '.gemini', 'antigravity-cli'), runner: 'agy', host: null },
    ],
  }
}

interface Disk {
  config: Uint8Array
  snapshot: Uint8Array
}

/** Rust as a stand-in: Node's fs, a folder list that `openFolder` grows as `add_source_folder` does. */
function services(defaults: readonly DefaultRoot[], disk: Disk, denied: ReadonlySet<string> = new Set(), statGate?: { readonly root: string; readonly wait: Promise<void>; start(): void; active: boolean }, mapped?: { readonly virtual: string; readonly actual: string; opened: boolean }, wslPort?: WslReaderPort): ReaderHostServices {
  let open: readonly SourceFolder[] = []
  const handlers: ((f: readonly SourceFolder[]) => void)[] = []
  const toStat = (s: { size: number; mtimeMs: number; isDirectory(): boolean }): FileStat => ({
    sizeBytes: s.size,
    mtimeMs: instant(Math.round(s.mtimeMs)),
    isDirectory: s.isDirectory(),
  })
  const actualPath = (path: string): string => mapped !== undefined && path.startsWith(mapped.virtual)
    ? join(mapped.actual, path.slice(mapped.virtual.length).replace(/^[\\/]+/u, '').replaceAll('\\', '/'))
    : path
  const scoped = (path: string): boolean => mapped === undefined || !path.startsWith(mapped.virtual) || mapped.opened
  return {
    stat: async (path) => {
      if (!scoped(path)) return null
      if (statGate?.active && path.startsWith(statGate.root)) {
        statGate.start()
        await statGate.wait
      }
      try {
        return toStat(await stat(actualPath(path)))
      } catch {
        return null
      }
    },
    list: async (path): Promise<readonly ListedEntry[]> => {
      if (!scoped(path)) throw Object.assign(new Error('Access is denied'), { reason: 'permission-denied' })
      if (denied.has(path)) throw Object.assign(new Error('Access is denied'), { reason: 'permission-denied' })
      let entries
      try {
        entries = await readdir(actualPath(path), { withFileTypes: true })
      } catch {
        throw Object.assign(new Error('not found'), { reason: 'not-found' })
      }
      return Promise.all(
        entries.map(async (e) => {
          const s = await stat(join(actualPath(path), e.name))
          return { name: e.name, isDirectory: s.isDirectory(), sizeBytes: s.size, mtimeMs: Math.round(s.mtimeMs) }
        }),
      )
    },
    read: async (path, offset, length) => {
      if (!scoped(path)) throw Object.assign(new Error('Access is denied'), { reason: 'permission-denied' })
      const realPath = actualPath(path)
      const handle = await open_(realPath).catch((thrown: unknown) => {
        // Rust names the reason (`ReadError::of_io`), and the scan tells a missing file from a failed read by it.
        throw Object.assign(new Error(String(thrown)), { reason: existsSync(realPath) ? 'io' : 'not-found' })
      })
      try {
        const buffer = new Uint8Array(length)
        const { bytesRead } = await handle.read(buffer, 0, length, offset)
        return buffer.subarray(0, bytesRead)
      } finally {
        await handle.close()
      }
    },
    gitCommonDirs: (cwds: readonly AbsPath[]) => Promise.resolve(cwds.map((c) => absPath(`${c}/.git`))),
    agySummaries: () => Promise.resolve(AGY_ROWS),
    // Copies, as Rust's are: the bridge hands each buffer over to the worker.
    readSnapshot: () => Promise.resolve(disk.snapshot.slice()),
    writeSnapshot: (bytes) => {
      disk.snapshot = new Uint8Array(bytes)
      return Promise.resolve()
    },
    sources: () => Promise.resolve(open),
    onSources: (handler) => {
      handlers.push(handler)
      return () => undefined
    },
    readSourcesConfig: () => Promise.resolve(disk.config.slice()),
    writeSourcesConfig: (bytes) => {
      disk.config = new Uint8Array(bytes)
      return Promise.resolve()
    },
    openFolder: (path, runner) => {
      const realPath = actualPath(path)
      if (!existsSync(realPath) || !statSync(realPath).isDirectory()) return Promise.reject(new Error(NO_FOLDER))
      if (mapped !== undefined && path.startsWith(mapped.virtual)) mapped.opened = true
      if (!open.some((f) => f.path === path)) {
        open = [...open, { path, runner }]
        // Rust emits before its reply, as `add_source_folder` does.
        for (const h of handlers) h(open)
      }
      return Promise.resolve(open)
    },
    closeFolder: (path) => {
      open = open.filter((f) => f.path !== path)
      for (const h of handlers) h(open)
      return Promise.resolve(open)
    },
    sourceDefaults: () => Promise.resolve({ machineName: MACHINE, roots: defaults }),
    ...(wslPort === undefined ? {} : { wsl: wslPort }),
  }
}

const open_ = (path: string): ReturnType<typeof open> => open(path, 'r')

interface Harness {
  readonly client: ReaderClient
  readonly service: ReaderService
  readonly seen: ReaderEvent[]
  readonly notes: ReaderNote[]
  next(kind: ReaderEvent['kind'], after: number): Promise<ReaderEvent>
}

function launch(s: ReaderHostServices, copies?: () => Promise<CopyStore>): Harness {
  const { port1, port2 } = new MessageChannel()
  cleanups.push(() => {
    port1.close()
    port2.close()
  })
  const notes: ReaderNote[] = []
  const seen: ReaderEvent[] = []
  const windowSide = port2 as unknown as Port
  if (s.storageRoot === undefined && copies === undefined) {
    const storage = mkdtempSync(join(tmpdir(), 'runs-empty-storage-'))
    cleanups.push(() => { rmSync(storage, { recursive: true, force: true }) })
    s = { ...s, storageRoot: () => Promise.resolve(absPath(storage)), storageDisk: nodeStorageDisk() }
  }
  serveBridge(windowSide, s, (note) => notes.push(note))
  const client = readerClient(workerTransport(windowSide))
  const waiters: (() => void)[] = []
  client.subscribe((event) => {
    seen.push(event)
    for (const w of waiters.splice(0)) w()
  })
  const workerSide = port1 as unknown as Port
  const service = runReaderWorker(workerSide, undefined, copies)
  port1.start()
  port2.start()
  return {
    client,
    service,
    seen,
    notes,
    async next(kind, after) {
      for (;;) {
        const found = seen.slice(after).find((e) => e.kind === kind)
        if (found !== undefined) return found
        await new Promise<void>((r) => waiters.push(r))
      }
    },
  }
}

async function view(h: Harness): Promise<SourcesView> {
  const reply = await h.client.getSourcesView({})
  if (!reply.ok) throw new Error(JSON.stringify(reply.error))
  return reply.value
}

const labelsIn = (disk: Disk, id: SourceId): readonly string[] => {
  const snapshot = scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot)))
  return [...new Set((snapshot?.entries ?? []).filter((e) => e.sourceId === id).map((e) => e.sourceLabel))]
}

describe('the source calls', () => {
  it.each(['copy', 'retain', 'delete', 'record', 'restart', 'notification-retain', 'notification-delete'] as const)('handles a scoped WSL open for %s', async (action) => {
    const { defaults } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const seed = launch(services(defaults, disk))
    await seed.service.idle()
    const config = readSourcesConfig(disk.config)
    if (config.state !== 'loaded') throw new Error('seed config missing')
    const localRoot = defaults[0]?.path
    const entry = config.config.sources.find((source) => source.rootPath === localRoot)
    if (entry === undefined || localRoot === undefined) throw new Error('seed source missing')
    const virtualRoot = '\\\\wsl.localhost\\Ubuntu\\home\\dev\\.claude\\projects'
    const mapped = { virtual: virtualRoot, actual: localRoot, opened: false }
    const virtualId = sourceIdOf(virtualRoot)
    const replace = (value: unknown): unknown => {
      if (typeof value === 'string') return value.replaceAll(localRoot, virtualRoot).replaceAll(entry.id, virtualId)
      if (Array.isArray(value)) return value.map(replace)
      if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replace(child)]))
      return value
    }
    disk.snapshot = new TextEncoder().encode(JSON.stringify(replace(JSON.parse(new TextDecoder().decode(disk.snapshot)))))
    disk.config = encodeSourcesConfig({
      ...config.config,
      sources: [{ ...entry, rootPath: absPath(virtualRoot), host: { kind: 'wsl', distro: 'Ubuntu', home: '/home/dev' } }],
    })
    const wslDone = JSON.stringify({ type: 'done', runs: 5, files: 8, changedRuns: 0, removedRuns: 0, problems: [], problemCount: 0, bytesRead: 0, filesRead: 0, gitCalls: 0, loadMs: 0, scanMs: 0, saveMs: 0, indexBytes: disk.snapshot.length })
    const wsl: WslReaderPort = {
      scan: () => Promise.resolve({ code: 0, last: wslDone, stderr: '', elapsedMs: 1 }),
      stop: () => Promise.resolve(),
      readIndex: () => Promise.resolve(disk.snapshot.slice()),
    }
    let opened: CopyStore | undefined
    const storageRoot = absPath(join(dirname(dirname(localRoot)), 'app-data', 'storage'))
    const copies = async (): Promise<CopyStore> => {
      opened ??= await CopyStore.open(nodeStorageDisk(), storageRoot)
      return opened
    }
    const host = services(defaults, disk, new Set(), undefined, mapped, wsl)
    let startOpen: (() => void) | undefined
    let releaseOpen: (() => void) | undefined
    const started = new Promise<void>((resolve) => { startOpen = resolve })
    const gate = new Promise<void>((resolve) => { releaseOpen = resolve })
    let startClose: (() => void) | undefined
    let releaseClose: (() => void) | undefined
    const closing = new Promise<void>((resolve) => { startClose = resolve })
    const closeGate = new Promise<void>((resolve) => { releaseClose = resolve })
    const delayNotification = action === 'notification-retain' || action === 'notification-delete'
    let releaseDefaults: (() => void) | undefined
    const defaultsGate = new Promise<void>((resolve) => { releaseDefaults = resolve })
    const h = launch({
      ...host,
      sourceDefaults: async () => {
        if (delayNotification) await defaultsGate
        return host.sourceDefaults()
      },
      openFolder: async (path, runner) => {
        if (action !== 'copy' && !delayNotification && path === virtualRoot) {
          startOpen?.()
          await gate
        }
        return host.openFolder(path, runner)
      },
      closeFolder: async (path) => {
        if (action === 'restart' && mapped.opened) {
          startClose?.()
          await closeGate
        }
        return host.closeFolder(path)
      },
    }, copies)
    await h.service.idle()
    expect(h.notes.some((note) => note.kind === 'wsl-scanned' && note.outcome === 'done')).toBe(true)
    expect((await view(h)).storagePolicy.estimatedCopyBytes).toBeGreaterThan(0)
    expect(mapped.opened).toBe(false)
    if (delayNotification) {
      expect(await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: [], purgeStoredCopy: false })).toMatchObject({ ok: true })
      await h.service.idle()
      const store = await copies()
      const saved = store.copies()
      expect(saved.some((row) => row.complete)).toBe(true)
      expect(await host.sources()).toHaveLength(1)
      const deleteStoredCopy = action === 'notification-delete'
      expect(await h.client.removeSource({ sourceId: virtualId, deleteStoredCopy })).toMatchObject({ ok: true })
      await h.service.idle()
      expect((await view(h)).sources).toEqual([])
      expect(await host.sources()).toEqual([])
      expect(store.copies()).toEqual(deleteStoredCopy ? [] : saved)
      expect(saved.every((row) => existsSync(join(storageRoot, row.stored)) === !deleteStoredCopy)).toBe(true)

      releaseDefaults?.()
      // This call also waits for the defaults probe, behind the pending folder notification.
      const missing = absPath(join(dirname(localRoot), 'missing-source'))
      expect(await h.client.addSource({ rootPath: missing, label: null })).toMatchObject({ ok: false })
      await h.service.idle()
      expect((await view(h)).sources).toEqual([])
      expect(readSourcesConfig(disk.config)).toMatchObject({ state: 'loaded', config: { sources: [] } })

      expect(await h.client.addSource({ rootPath: absPath(virtualRoot), label: null })).toMatchObject({ ok: true })
      await h.service.idle()
      expect((await view(h)).sources.map((source) => source.id)).toEqual([virtualId])
      const readded = readSourcesConfig(disk.config)
      expect(readded.state === 'loaded' && readded.config.removedSources).toBeUndefined()
      return
    }
    if (action === 'record') {
      const index = await h.client.getIndexView({ range: 'all', brush: null, asOf: instant(Date.parse('2026-12-03T12:00:00Z')), timeZone: 'UTC', hiddenSourceLabels: [], filters: [] })
      const row = index.ok ? index.value.projectGalaxies[0]?.runs[0]?.row : undefined
      if (row === undefined) throw new Error('WSL record missing')
      const record = h.client.getRecordView({ runId: row.runId })
      await started
      expect(await h.client.removeSource({ sourceId: virtualId, deleteStoredCopy: false })).toMatchObject({ ok: true })
      releaseOpen?.()
      await record
    } else {
      expect(await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: [], purgeStoredCopy: false })).toMatchObject({ ok: true })
      if (action !== 'copy') {
        await started
        expect(await h.client.removeSource({ sourceId: virtualId, deleteStoredCopy: action === 'delete' })).toMatchObject({ ok: true })
        expect((await view(h)).sources).toEqual([])
        releaseOpen?.()
      }
    }
    if (action === 'restart') {
      await closing
      try {
        expect(await host.sources()).toHaveLength(1)
        const restarted = launch(host, copies)
        await restarted.service.idle()
        expect((await view(restarted)).sources).toEqual([])
        expect(readSourcesConfig(disk.config)).toMatchObject({ state: 'loaded', config: { sources: [] } })
      } finally {
        releaseClose?.()
      }
    }
    await h.service.idle()
    if (action !== 'copy') {
      expect((await view(h)).sources).toEqual([])
      expect(readSourcesConfig(disk.config)).toMatchObject({ state: 'loaded', config: { sources: [] } })
      expect(await host.sources()).toEqual([])
      expect(opened?.copies() ?? []).toEqual([])
      return
    }
    expect(mapped.opened).toBe(true)
    if (opened === undefined) throw new Error('copy store was not opened')
    expect(opened.storedCopyBytes).toBeGreaterThan(0)
  })

  it('tells the UI when a background copy fails, so progress can end', async () => {
    const { defaults, root } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const storageRoot = absPath(join(root, 'app-data', 'storage'))
    const baseDisk = nodeStorageDisk()
    let failWrites = false
    const storageDisk: StorageDisk = {
      ...baseDisk,
      create: async (path, bytes) => {
        if (failWrites && path.startsWith(`${storageRoot}/sources/`)) throw new Error('the storage disk is full')
        await baseDisk.create(path, bytes)
      },
      append: async (path, bytes) => {
        if (failWrites && path.startsWith(`${storageRoot}/sources/`)) throw new Error('the storage disk is full')
        await baseDisk.append(path, bytes)
      },
    }
    let opened: CopyStore | undefined
    const copies = async (): Promise<CopyStore> => {
      opened ??= await CopyStore.open(storageDisk, storageRoot)
      return opened
    }
    const h = launch(services(defaults, disk), copies)
    await h.service.idle()
    failWrites = true
    const from = h.seen.length
    expect(await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: [], purgeStoredCopy: false })).toMatchObject({ ok: true })
    await h.service.idle()
    // Events cross a message port, so the UI side hears them a turn later.
    const failed = await h.next('copy-failed', from)
    expect(failed).toMatchObject({ kind: 'copy-failed', why: expect.stringContaining('the storage disk is full') as unknown })
    expect(h.seen.slice(from).filter((event) => event.kind === 'copy-failed')).toHaveLength(1)
  })

  it.each([false, true])('keeps a removed local source out of native adoption (deleteStoredCopy=%s)', async (deleteStoredCopy) => {
    const { defaults, root } = home()
    const fixture = defaults[1]
    if (fixture === undefined) throw new Error('fixture root missing')
    const path = absPath('C:\\Example\\.codex\\sessions')
    const id = sourceIdOf(path)
    const seed = withSource(EMPTY_CONFIG, { rootPath: path, runner: fixture.runner, label: 'Example', host: { kind: 'windows' } }, 1)
    if (!seed.ok) throw new Error('fixture source missing')
    const disk: Disk = {
      config: encodeSourcesConfig({ ...seed.value.config, storagePolicy: { keepCopy: true, excludePatterns: [] } }),
      snapshot: new Uint8Array(0),
    }
    const storageRoot = absPath(join(root, 'storage'))
    const mapped = { virtual: path, actual: fixture.path, opened: false }
    const host = {
      ...services([], disk, new Set(), undefined, mapped),
      storageRoot: () => Promise.resolve(storageRoot),
      storageDisk: nodeStorageDisk(),
    }
    let releaseDefaults: (() => void) | undefined
    let notify: (() => void) | undefined
    const defaultsGate = new Promise<void>((resolve) => { releaseDefaults = resolve })
    const notificationSeen = new Promise<void>((resolve) => { notify = resolve })
    const h = launch({
      ...host,
      onSources: (handler) => host.onSources((folders) => {
        if (folders.some((folder) => sourceIdOf(folder.path) === id)) notify?.()
        handler(folders)
      }),
      sourceDefaults: async () => {
        await defaultsGate
        return host.sourceDefaults()
      },
    })
    await notificationSeen
    await h.service.idle()
    const rows = async () => (await CopyStore.open(host.storageDisk, storageRoot)).copies()
    const saved = await rows()
    expect(saved).toHaveLength(3)
    expect(saved.every((row) => row.complete && row.sourceId === id)).toBe(true)

    const absent = async (reader: Harness): Promise<void> => {
      expect.soft((await view(reader)).sources).toEqual([])
      expect.soft(readSourcesConfig(disk.config)).toMatchObject({ state: 'loaded', config: { sources: [] } })
      expect.soft(await rows()).toEqual(deleteStoredCopy ? [] : saved)
      expect.soft(saved.every((row) => existsSync(join(storageRoot, row.stored)) === !deleteStoredCopy)).toBe(true)
    }
    expect(await h.client.removeSource({ sourceId: id, deleteStoredCopy })).toMatchObject({ ok: true })
    await h.service.idle()
    await absent(h)

    releaseDefaults?.()
    // A refused add waits behind adoption on the same defaults probe.
    expect(await h.client.addSource({ rootPath: absPath(join(root, 'missing')), label: null })).toMatchObject({ ok: false })
    await h.service.idle()
    await absent(h)
    if ((await view(h)).sources.length > 0) return

    // A native registration can also outlive the worker.
    const restartedHost = { ...host, ...services([], disk, new Set(), undefined, mapped) }
    await restartedHost.openFolder(path, fixture.runner)
    const restarted = launch(restartedHost)
    await restarted.service.idle()
    await absent(restarted)

    expect(await restarted.client.addSource({ rootPath: path, label: null })).toMatchObject({ ok: true })
    await restarted.service.idle()
    expect((await view(restarted)).sources.map((source) => source.id)).toEqual([id])
    expect((await rows()).filter((row) => row.complete)).toHaveLength(saved.length)
  })

  it('refuses a never-copy save whose preview is out of date, and one made while a copy runs', async () => {
    const { defaults, root } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const base = nodeStorageDisk()
    let started = (): void => undefined
    let release = (): void => undefined
    const copying = new Promise<void>((resolve) => { started = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    const storageDisk: StorageDisk = {
      ...base,
      append: async (path, bytes) => {
        started()
        await gate
        await base.append(path, bytes)
      },
    }
    const store = await CopyStore.open(storageDisk, absPath(join(root, 'storage')))
    const h = launch(services(defaults, disk), () => Promise.resolve(store))
    await h.service.idle()
    const excludePatterns = ['*.jsonl']
    const before = await h.client.previewStoragePolicy({ excludePatterns })
    if (!before.ok) throw new Error(JSON.stringify(before.error))
    expect(before.value).toEqual({ matchCount: 0, matchBytes: 0 })

    expect(await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: [], purgeStoredCopy: false })).toMatchObject({ ok: true })
    await copying
    const save = { keepCopy: true, excludePatterns, purgeStoredCopy: false }
    expect(await h.client.setStoragePolicy({ ...save, previewed: before.value })).toEqual({ ok: false, error: { kind: 'copy-running' } })
    release()
    await h.service.idle()
    const stored = store.copies()
    expect(stored.length).toBeGreaterThan(0)

    const current = await h.client.previewStoragePolicy({ excludePatterns })
    if (!current.ok) throw new Error(JSON.stringify(current.error))
    expect(current.value.matchCount).toBeGreaterThan(0)
    expect(await h.client.setStoragePolicy({ ...save, previewed: before.value })).toEqual({ ok: false, error: { kind: 'preview-stale', current: current.value } })
    await h.service.idle()
    expect(store.copies()).toEqual(stored)
    expect(readSourcesConfig(disk.config)).toMatchObject({ state: 'loaded', config: { storagePolicy: { excludePatterns: [] } } })

    expect(await h.client.setStoragePolicy({ ...save, previewed: current.value })).toMatchObject({ ok: true, value: { excludePatterns } })
    await h.service.idle()
    expect(store.matching(excludePatterns).stored).toEqual([])
  })

  it('retries an acknowledged purge after the storage disk recovers and the profile reopens', async () => {
    const { defaults, root } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const storageRoot = absPath(join(root, 'app-data', 'storage'))
    let refuseDelete = true
    let opened: CopyStore | undefined
    const baseDisk = nodeStorageDisk()
    const storageDisk: StorageDisk = {
      ...baseDisk,
      removeFile: async (path) => {
        if (refuseDelete) {
          refuseDelete = false
          throw new Error('temporary refusal')
        }
        await baseDisk.removeFile(path)
      },
    }
    const copies = async (): Promise<CopyStore> => {
      opened ??= await CopyStore.open(storageDisk, storageRoot)
      return opened
    }
    const h = launch(services(defaults, disk), copies)
    await h.service.idle()
    await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: [], purgeStoredCopy: false })
    await h.service.idle()
    if (opened === undefined || opened.copies().length === 0) throw new Error('fixture copies missing')
    expect(await h.client.setStoragePolicy({ keepCopy: false, excludePatterns: [], purgeStoredCopy: true })).toMatchObject({ ok: true })
    await h.service.idle()
    expect(opened.copies().length).toBeGreaterThan(0)

    const reopenedStore = await CopyStore.open(storageDisk, storageRoot)
    const reopened = launch(services(defaults, disk), () => Promise.resolve(reopenedStore))
    await reopened.service.idle()
    expect(reopenedStore.copies()).toEqual([])
    expect(readSourcesConfig(disk.config)).toMatchObject({ state: 'loaded', config: { storagePolicy: { keepCopy: false } } })
  })

  it('keeps copies after a failed removal followed by a request to retain them', async () => {
    const { defaults, root } = home()
    const source = defaults.find((candidate) => candidate.runner === 'codex')
    if (source === undefined) throw new Error('fixture source missing')
    const id = sourceIdOf(source.path)
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const storageRoot = absPath(join(root, 'storage'))
    const storageDisk = nodeStorageDisk()
    const host = { ...services([source], disk), storageRoot: () => Promise.resolve(storageRoot), storageDisk }
    let refuse = false
    const h = launch({
      ...host,
      writeSourcesConfig: (bytes) => refuse ? Promise.reject(new Error('temporary refusal')) : host.writeSourcesConfig(bytes),
    })
    await h.service.idle()
    expect(await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: [], purgeStoredCopy: false })).toMatchObject({ ok: true })
    await h.service.idle()
    const rows = async () => (await CopyStore.open(storageDisk, storageRoot)).copies()
    const saved = await rows()
    expect(saved).toHaveLength(3)
    expect(saved.every((row) => row.complete && row.sourceId === id)).toBe(true)

    refuse = true
    expect(await h.client.removeSource({ sourceId: id, deleteStoredCopy: true })).toMatchObject({ ok: false })
    expect(await rows()).toEqual(saved)
    refuse = false
    // A failed removal is allowed to leave the source in place. Otherwise explicitly re-add it.
    if (!(await view(h)).sources.some((entry) => entry.id === id)) {
      expect(await h.client.addSource({ rootPath: absPath(source.path), label: null })).toMatchObject({ ok: true })
      await h.service.idle()
    }
    expect(await h.client.removeSource({ sourceId: id, deleteStoredCopy: false })).toMatchObject({ ok: true })
    await h.service.idle()
    expect(await rows()).toEqual(saved)
    rmSync(source.path, { recursive: true })
    await launch(host).service.idle()
    expect(await rows()).toEqual(saved)
    expect(saved.every((row) => existsSync(join(storageRoot, row.stored)))).toBe(true)
  })

  it('replays a failed source deletion and keeps unrelated copies', async () => {
    const { defaults, root } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const storageRoot = absPath(join(root, 'storage'))
    const base = nodeStorageDisk()
    let refused = false
    const store = await CopyStore.open({
      ...base,
      removeFile: async (path) => {
        if (!refused) {
          refused = true
          throw new Error('temporary refusal')
        }
        await base.removeFile(path)
      },
    }, storageRoot)
    const host = services(defaults, disk)
    let refuseWrite = false
    let startWrite = (): void => undefined
    let finishWrite = (): void => undefined
    const started = new Promise<void>((resolve) => { startWrite = resolve })
    const finish = new Promise<void>((resolve) => { finishWrite = resolve })
    const h = launch({
      ...host,
      writeSourcesConfig: async (bytes) => {
        if (refuseWrite) {
          refuseWrite = false
          startWrite()
          await finish
          throw new Error('temporary refusal')
        }
        await host.writeSourcesConfig(bytes)
      },
    }, () => Promise.resolve(store))
    await h.service.idle()
    expect(await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: [], purgeStoredCopy: false })).toMatchObject({ ok: true })
    await h.service.idle()
    const removed = store.copies()[0]
    if (removed === undefined) throw new Error('fixture copy missing')
    const target = join(storageRoot, removed.stored)
    const survivors = store.copies().filter((row) => row.sourceId !== removed.sourceId)
    expect(survivors.length).toBeGreaterThan(0)
    expect(await h.client.removeSource({ sourceId: removed.sourceId, deleteStoredCopy: true })).toMatchObject({ ok: true })
    await h.service.idle()
    expect(refused).toBe(true)
    expect(existsSync(target)).toBe(true)
    expect(readSourcesConfig(disk.config)).toMatchObject({
      state: 'loaded',
      config: { pendingSourceDeletions: [removed.sourceId] },
    })
    const excludePatterns = ['/example/another-exclusion']
    const other = survivors[0]
    if (other === undefined) throw new Error('unrelated fixture copy missing')
    refuseWrite = true
    const failed = h.client.removeSource({ sourceId: other.sourceId, deleteStoredCopy: true })
    await started
    const policy = h.client.setStoragePolicy({ keepCopy: false, excludePatterns, purgeStoredCopy: false })
    finishWrite()
    expect(await failed).toMatchObject({ ok: false })
    expect(await policy).toMatchObject({ ok: true })
    await h.service.idle()

    const acknowledged = disk.config.slice()
    const fallback = services(defaults, disk)
    const unreadable = launch({
      ...fallback,
      readSourcesConfig: () => Promise.reject(new Error('temporary refusal')),
    }, () => Promise.resolve(store))
    await unreadable.service.idle()
    expect(disk.config).toEqual(acknowledged)
    const extraFolder = absPath(join(root, 'extra'))
    mkdirSync(extraFolder)
    await fallback.openFolder(extraFolder, 'codex')
    expect(await unreadable.client.addSource({ rootPath: extraFolder, label: null })).toMatchObject({ ok: false })
    expect(await unreadable.client.relabelSource({ sourceId: other.sourceId, label: 'Example' })).toMatchObject({ ok: false })
    expect(await unreadable.client.removeSource({ sourceId: other.sourceId, deleteStoredCopy: false })).toMatchObject({ ok: false })
    expect(await unreadable.client.setStoragePolicy({ keepCopy: false, excludePatterns: [], purgeStoredCopy: false })).toMatchObject({ ok: false })
    expect(disk.config).toEqual(acknowledged)
    expect(existsSync(target)).toBe(true)

    const reopened = await CopyStore.open(base, storageRoot)
    const restarted = launch(services(defaults, disk), () => Promise.resolve(reopened))
    await restarted.service.idle()
    expect((await view(restarted)).sources.some((source) => source.id === removed.sourceId)).toBe(false)
    expect(existsSync(target)).toBe(false)
    expect(reopened.copies()).toEqual(survivors)
    expect(survivors.every((row) => existsSync(join(storageRoot, row.stored)))).toBe(true)
    const config = readSourcesConfig(disk.config)
    expect(config).toMatchObject({ state: 'loaded', config: { storagePolicy: { keepCopy: false, excludePatterns } } })
    expect(config.state === 'loaded' && config.config.pendingSourceDeletions).toBeUndefined()
  })

  it.each(['incremental', 'full'] as const)('deletes copies newly excluded after a %s scan', async (mode) => {
    const { defaults, root } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const storageRoot = absPath(join(root, 'storage'))
    const store = await CopyStore.open(nodeStorageDisk(), storageRoot)
    const h = launch(services(defaults, disk), () => Promise.resolve(store))
    await h.service.idle()
    const pattern = '/example/newly-excluded'
    expect(await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: [pattern], purgeStoredCopy: false })).toMatchObject({ ok: true })
    await h.service.idle()
    const source = defaults[0]
    if (source === undefined) throw new Error('fixture source missing')
    const row = store.copies().find((copy) => copy.sourceId === sourceIdOf(source.path) && copy.original.endsWith('.jsonl') && !copy.original.includes('/subagents/'))
    if (row === undefined) throw new Error('fixture copy missing')
    const path = join(storageRoot, row.stored)
    const saved = store.copies()
    const runCopies = saved.filter((copy) => copy.runId === row.runId)
    expect(runCopies.length).toBeGreaterThan(1)
    expect(runCopies.every((copy) => existsSync(join(storageRoot, copy.stored)))).toBe(true)
    expect(await h.client.previewStoragePolicy({ excludePatterns: [pattern] })).toMatchObject({ ok: true, value: { matchCount: 0 } })
    appendFileSync(row.original, '\n' + JSON.stringify({
      type: 'user',
      cwd: pattern,
      sessionId: '00000000-0000-4000-8000-000000000101',
      uuid: '00000000-0000-4000-9000-000000000999',
      timestamp: '2026-11-20T10:00:00.000Z',
      message: { role: 'user', content: 'Verify the sample.' },
    }) + '\n')
    expect(await h.client.rescanSources({ sourceIds: null, mode })).toMatchObject({ ok: true })
    await h.service.idle()
    const snapshot = scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot)))
    expect(snapshot?.files.find((file) => file.path === row.original)?.cwds).toContain(pattern)
    expect(existsSync(path)).toBe(false)
    expect(runCopies.every((copy) => !existsSync(join(storageRoot, copy.stored)))).toBe(true)
    const survivors = saved.filter((copy) => copy.runId !== row.runId)
    expect(store.copies()).toEqual(survivors)
    expect(survivors.every((copy) => existsSync(join(storageRoot, copy.stored)))).toBe(true)
  })

  it.each(['root lookup', 'manifest read'])('retries storage in the same worker after a refused %s', async (failure) => {
    const { defaults, root } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const storageRoot = absPath(join(root, 'storage'))
    const base = nodeStorageDisk()
    const store = await CopyStore.open(base, storageRoot)
    const h = launch(services(defaults, disk), () => Promise.resolve(store))
    await h.service.idle()
    expect(await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: [], purgeStoredCopy: false })).toMatchObject({ ok: true })
    await h.service.idle()
    const row = store.copies()[0]
    if (row === undefined) throw new Error('fixture copy missing')
    const request = { excludePatterns: [row.original] }
    const normal = await h.client.previewStoragePolicy(request)
    if (!normal.ok) throw new Error('fixture preview failed')
    expect(normal.value.matchCount).toBeGreaterThan(0)
    const enable = { keepCopy: true, excludePatterns: [], purgeStoredCopy: false }
    expect(await h.client.setStoragePolicy({ ...enable, keepCopy: false })).toMatchObject({ ok: true })
    await h.service.idle()

    let refuse = true
    let rootLookups = 0
    let manifestReads = 0
    const why = `storage ${failure} refused`
    const reopened = launch({
      ...services(defaults, disk),
      storageRoot: () => {
        rootLookups += 1
        return refuse && failure === 'root lookup' ? Promise.reject(new Error(why)) : Promise.resolve(storageRoot)
      },
      storageDisk: {
        ...base,
        readRange: (path, offset, length) => {
          manifestReads += 1
          return refuse && failure === 'manifest read' ? Promise.reject(new Error(why)) : base.readRange(path, offset, length)
        },
      },
    })
    await reopened.service.idle()
    expect(await reopened.client.previewStoragePolicy(request)).toMatchObject({ ok: false, error: { kind: 'storage-failed', why } })
    expect(existsSync(join(storageRoot, row.stored))).toBe(true)

    refuse = false
    const attempts = rootLookups
    const previews = await Promise.all([
      reopened.client.previewStoragePolicy(request),
      reopened.client.previewStoragePolicy(request),
    ])
    const expected = { ok: true, value: normal.value }
    expect(previews).toMatchObject([expected, expected])
    expect(rootLookups).toBe(attempts + 1)
    expect(manifestReads).toBeGreaterThan(0)
    expect(await reopened.client.setStoragePolicy(enable)).toMatchObject({ ok: true, value: { keepCopy: true } })
    await reopened.service.idle()
    const afterCopy = rootLookups
    expect(await reopened.client.previewStoragePolicy(request)).toMatchObject(expected)
    expect(rootLookups).toBe(afterCopy)
  })

  it.each(['settings', 'startup'])('keeps newer exclusions while a %s purge unlinks copies', async (phase) => {
    const { defaults, root } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const storageRoot = absPath(join(root, 'storage'))
    const base = nodeStorageDisk()
    let pause = false
    let start = (): void => undefined
    let release = (): void => undefined
    const started = new Promise<void>((resolve) => { start = resolve })
    const wait = new Promise<void>((resolve) => { release = resolve })
    const store = await CopyStore.open({
      ...base,
      removeFile: async (path) => {
        if (pause) {
          start()
          await wait
        }
        await base.removeFile(path)
      },
    }, storageRoot)
    const openProfile = () => launch(services(defaults, disk), () => Promise.resolve(store))
    let h = openProfile()
    await h.service.idle()
    await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: [], purgeStoredCopy: false })
    await h.service.idle()
    const paths = store.copies().map((row) => join(storageRoot, row.stored))
    expect(paths.length).toBeGreaterThan(0)
    const purge = { keepCopy: false, excludePatterns: [], purgeStoredCopy: true }
    pause = true
    if (phase === 'startup') {
      const saved = readSourcesConfig(disk.config)
      if (saved.state !== 'loaded') throw new Error('missing config')
      disk.config = encodeSourcesConfig({ ...saved.config, storagePolicy: purge })
      h = openProfile()
    } else {
      expect((await h.client.setStoragePolicy(purge)).ok).toBe(true)
    }
    await started
    const latest = { keepCopy: false, excludePatterns: ['private-folder'] }
    expect((await h.client.setStoragePolicy({ ...latest, purgeStoredCopy: false })).ok).toBe(true)
    release()
    await h.service.idle()
    expect((await CopyStore.open(base, storageRoot)).copies()).toEqual([])
    expect(paths.filter(existsSync)).toEqual([])
    const saved = readSourcesConfig(disk.config)
    expect(saved.state === 'loaded' && saved.config.storagePolicy).toEqual(latest)
  })

  it('copies and purges local logs without opening a WSL folder with no candidates', async () => {
    const { defaults, root } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const path = String.raw`\\wsl.localhost\Test\home\dev\.claude\projects`
    const host = services([...defaults, {
      path, runner: 'claude_code', host: { kind: 'wsl', distro: 'Test', home: '/home/dev' },
    }], disk, new Set(), undefined, undefined, {
      scan: () => Promise.reject(new Error('offline')),
      stop: () => Promise.resolve(),
      readIndex: () => Promise.reject(new Error('offline')),
    })
    const store = await CopyStore.open(nodeStorageDisk(), absPath(join(root, 'storage')))
    let release = (): void => undefined
    const wait = new Promise<void>((resolve) => { release = resolve })
    const h = launch({
      ...host,
      openFolder: (folder, runner) => folder === path ? wait.then(() => []) : host.openFolder(folder, runner),
    }, () => Promise.resolve(store))
    await h.service.idle()
    expect((await view(h)).sources.some((source) => source.rootPath === path)).toBe(true)
    try {
      expect((await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: [], purgeStoredCopy: false })).ok).toBe(true)
      await expect.poll(() => store.storedCopyBytes).toBeGreaterThan(0)
      expect((await h.client.setStoragePolicy({ keepCopy: false, excludePatterns: [], purgeStoredCopy: true })).ok).toBe(true)
      await expect.poll(() => store.copies().length).toBe(0)
    } finally {
      release()
      await h.service.idle()
    }
  })

  it.each(['purge', 'exclude', 'remove-source', 'save-after-purge', 'disable'])('handles %s behind a gated copy', async (operation) => {
    const { defaults, root } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const storageRoot = join(root, 'app-data', 'storage')
    let opened: CopyStore | undefined
    const store = async (): Promise<CopyStore> => {
      opened ??= await CopyStore.open(nodeStorageDisk(), absPath(storageRoot))
      return opened
    }
    let release = (): void => undefined
    let markStarted = (): void => undefined
    const stopped = new Promise<void>((resolve) => { release = resolve })
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    const gate = { root: defaults[0]?.path ?? '', wait: stopped, start: markStarted, active: false }
    const h = launch(services(defaults, disk, new Set(), gate), store)
    await h.service.idle()
    const snapshot = scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot)))
    if (snapshot === null) throw new Error('missing snapshot')
    const { sources } = await view(h)
    const plan = copyPlanOf(snapshot, sources, [], [])
    const firstPatterns = operation === 'disable' ? ['.codex'] : []
    const first = copyPlanOf(snapshot, sources, [], firstPatterns)
    if (operation === 'disable') expect(first.files.length).toBeLessThan(plan.files.length)
    gate.active = true
    const enable = await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: firstPatterns, purgeStoredCopy: false })
    expect(enable.ok).toBe(true)
    await started
    if (operation === 'disable') {
      expect((await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: [], purgeStoredCopy: false })).ok).toBe(true)
      expect((await h.client.setStoragePolicy({ keepCopy: false, excludePatterns: [], purgeStoredCopy: false })).ok).toBe(true)
    } else if (operation === 'purge' || operation === 'save-after-purge') {
      expect(await h.client.setStoragePolicy({ keepCopy: false, excludePatterns: [], purgeStoredCopy: true })).toMatchObject({ ok: true })
      if (operation === 'save-after-purge') {
        expect((await h.client.setStoragePolicy({ keepCopy: false, excludePatterns: ['private-folder'], purgeStoredCopy: false })).ok).toBe(true)
      }
    } else if (operation === 'exclude') {
      expect(await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: ['.claude'], purgeStoredCopy: false })).toMatchObject({ ok: true })
    } else {
      const current = await view(h)
      const source = current.sources.find((candidate) => candidate.rootPath === defaults[0]?.path)
      if (source === undefined) throw new Error('fixture source missing')
      expect(await h.client.removeSource({ sourceId: source.id, deleteStoredCopy: true })).toMatchObject({ ok: true })
    }
    release()
    await h.service.idle()
    if (opened === undefined) throw new Error('copy store did not open')
    const reopened = await CopyStore.open(nodeStorageDisk(), absPath(storageRoot))
    if (operation === 'save-after-purge') {
      expect(readSourcesConfig(disk.config)).toMatchObject({ config: { storagePolicy: { excludePatterns: ['private-folder'] } } })
    }
    for (const file of plan.files) {
      const retained = operation === 'disable' ? first.files.some((entry) => entry.original === file.original)
        : (operation === 'exclude' || operation === 'remove-source') && !file.original.includes('/.claude/')
      expect(existsSync(join(storageRoot, file.stored)), file.stored).toBe(retained)
    }
    const onDisk = [...filesUnder(storageRoot)].map((path) => relative(storageRoot, path)).sort()
    expect(onDisk).toEqual(['manifest.json', ...reopened.copies().map((row) => row.stored)].sort())
    if (operation === 'purge' || operation === 'save-after-purge') expect(reopened.copies()).toEqual([])
    if (operation === 'exclude') {
      expect(reopened.copies().some((row) => row.original.includes('/.claude/'))).toBe(false)
      expect(reopened.copies().some((row) => row.complete)).toBe(true)
    }
    if (operation === 'remove-source') {
      expect(reopened.copies().some((row) => row.sourceId === sourceIdOf(defaults[0]?.path ?? ''))).toBe(false)
      expect(reopened.copies().some((row) => row.complete)).toBe(true)
    }
  })

  it('getIndexView answers anew when a source comes or goes without a new index version', async () => {
    const { defaults, root } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const h = launch(services(defaults, disk))
    await h.next('scan-finished', 0)
    await h.service.idle()
    const empty = join(root, 'empty')
    mkdirSync(empty)
    const request = { range: 'all', brush: null, asOf: instant(Date.parse('2026-12-03T12:00:00Z')), timeZone: 'UTC', hiddenSourceLabels: [], filters: [] } as const
    const labels = async (): Promise<string[]> => {
      const reply = await h.client.getIndexView(request)
      if (!reply.ok) throw new Error(JSON.stringify(reply.error))
      return reply.value.sourceGroups.map((g) => g.label)
    }
    expect(await labels()).toEqual([MACHINE])

    const from = h.seen.length
    const added = await h.client.addSource({ rootPath: absPath(empty), label: 'empty-box' })
    if (!added.ok) throw new Error(JSON.stringify(added.error))
    await h.next('scan-finished', from)
    await h.service.idle()
    expect(await labels()).toEqual([MACHINE, 'empty-box'])

    const removed = await h.client.removeSource({ sourceId: added.value.source.id, deleteStoredCopy: false })
    if (!removed.ok) throw new Error(JSON.stringify(removed.error))
    await h.service.idle()
    expect(await labels()).toEqual([MACHINE])
  })

  it('remembers even an empty discovery and skips the probe on restart', async () => {
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    expect((await view(launch(services([], disk)))).sources).toEqual([])
    let probes = 0
    const again = launch({
      ...services([], disk),
      sourceDefaults: () => {
        probes += 1
        return Promise.resolve({ machineName: MACHINE, roots: [] })
      },
    })
    expect((await view(again)).sources).toEqual([])
    expect(probes).toBe(0)
    expect(readSourcesConfig(disk.config)).toMatchObject({ state: 'loaded', config: { sources: [] } })
  })

  it('does not discover on saved-folder echoes or restore a folder after removal', async () => {
    const { defaults } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const roots = defaults.slice(0, 1)
    await launch(services(roots, disk)).service.idle()

    let probes = 0
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const saved = launch({
      ...services(roots, disk),
      sourceDefaults: async () => {
        probes += 1
        await gate
        return { machineName: MACHINE, roots }
      },
    })
    await saved.service.idle()
    const [source] = (await view(saved)).sources
    if (source === undefined) throw new Error('missing saved source')
    expect(await saved.client.removeSource({ sourceId: source.id, deleteStoredCopy: false })).toMatchObject({ ok: true })
    release()
    // A second bridge call follows the release of any outstanding discovery reply.
    await view(saved)
    await saved.service.idle()
    expect((await view(launch(services(roots, disk)))).sources).toEqual([])
    expect(probes).toBe(0)
  })

  it('adopts a newly opened legacy folder without adopting removed folders from the same event', async () => {
    const { defaults } = home()
    const [saved, legacy] = defaults
    if (saved === undefined || legacy === undefined) throw new Error('missing fixture roots')
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    await launch(services([saved], disk)).service.idle()
    let release = (): void => undefined
    let probeStarted = (): void => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const started = new Promise<void>((resolve) => { probeStarted = resolve })
    const host = {
      ...services(defaults, disk),
      sourceDefaults: async () => {
        probeStarted()
        await gate
        return { machineName: MACHINE, roots: defaults }
      },
    }
    const h = launch(host)
    await h.service.idle()
    await host.openFolder(absPath(legacy.path), legacy.runner)
    await started
    expect(await h.client.removeSource({ sourceId: sourceIdOf(saved.path), deleteStoredCopy: false })).toMatchObject({ ok: true })
    const from = h.seen.length
    release()
    await h.next('sources-changed', from)
    expect((await view(h)).sources.map((source) => source.id)).toEqual([sourceIdOf(legacy.path)])
  })

  it('retries discovery on the next launch after the bridge rejects the probe', async () => {
    const { defaults } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const failed = launch({
      ...services(defaults, disk),
      sourceDefaults: () => Promise.reject(new Error('discovery unavailable')),
    })
    expect((await view(failed)).sources).toEqual([])
    expect((await view(launch(services(defaults, disk)))).sources).toHaveLength(3)
  })

  it.each(['local', 'mixed local and WSL', 'legacy share', 'missing reader', 'missing Node'])(
    'separates saved-source launch from WSL Git lookup (%s)',
    async (mode) => {
      const { defaults: [fixture] } = home()
      if (fixture === undefined) throw new Error('missing fixture root')
      const wslHost = { kind: 'wsl' as const, distro: 'Fixture', home: '/fixture' }
      const share = '//wsl.localhost/Fixture/fixture/logs'
      const mixed = mode === 'mixed local and WSL'
      const path = mode === 'local' || mixed ? fixture.path : share
      const saved = withSource(EMPTY_CONFIG, {
        rootPath: absPath(path),
        runner: fixture.runner,
        label: 'Orchard',
        host: mode.startsWith('missing') ? wslHost : null,
      }, 0)
      if (!saved.ok) throw new Error('could not save fixture source')
      let config = saved.value.config
      if (mixed) {
        const extra = withSource(config, {
          rootPath: absPath(share), runner: fixture.runner, label: 'Meadow', host: null,
        }, 0)
        if (!extra.ok) throw new Error('could not save the WSL fixture source')
        config = extra.value.config
      }
      const disk: Disk = { config: encodeSourcesConfig(config), snapshot: new Uint8Array(0) }
      const files = services([], disk)
      const toFixture = (p: AbsPath): AbsPath => {
        const normalized = p.replaceAll('\\', '/')
        if (!normalized.startsWith(share)) return p
        return absPath((mixed ? fixture.path + '-missing' : fixture.path) + normalized.slice(share.length))
      }
      const calls: string[] = []
      const sourcesAsked: unknown[] = []
      let folders: readonly SourceFolder[] = []
      const adapter = tauriServices((command, args) => {
        calls.push(command)
        switch (command) {
          case 'source_folders':
          case 'add_source_folder':
            return Promise.resolve(folders)
          case 'machine_name':
            return Promise.resolve(MACHINE)
          case 'wsl_sources':
            return Promise.resolve([{ ...wslHost, isDefault: true, running: true, roots: [] }])
          case 'git_common_dirs': {
            const cwds: unknown = args instanceof Uint8Array ? undefined : args?.['cwds']
            const source: unknown = args instanceof Uint8Array ? undefined : args?.['source']
            sourcesAsked.push(typeof source === 'object' && source !== null && 'kind' in source ? source.kind : null)
            return Promise.resolve({ dirs: Array.isArray(cwds) ? cwds.map(() => null) : [], elapsedMs: 0 })
          }
          default:
            return Promise.reject(new Error('unexpected invoke'))
        }
      })
      const h = launch({
        ...files,
        stat: (p) => files.stat(toFixture(p)),
        list: (p) => files.list(toFixture(p)),
        read: (p, offset, length) => files.read(toFixture(p), offset, length),
        sources: () => adapter.sources(),
        openFolder: (p, runner) => {
          folders = [...folders, { path: p, runner }]
          return adapter.openFolder(p, runner)
        },
        sourceDefaults: () => adapter.sourceDefaults(),
        gitCommonDirs: (cwds) => adapter.gitCommonDirs(cwds),
        wsl: {
          scan: () => mode === 'missing Node'
            ? Promise.resolve({ code: NO_NODE_EXIT, last: null, stderr: '', elapsedMs: 0 })
            : Promise.reject(new Error(NO_WSL_READER)),
          stop: () => Promise.resolve(),
          readIndex: () => Promise.resolve(new Uint8Array(0)),
        },
      })
      await h.service.idle()
      expect(h.service.runCount).toBeGreaterThan(0)
      expect(calls.filter((command) => command === 'machine_name' || command === 'wsl_sources'))
        .toEqual(mode === 'local' ? [] : ['wsl_sources'])
      // The fixture folder has a Mac path, so git runs on this computer when no source is in WSL.
      expect(sourcesAsked).toEqual([mode === 'local' ? 'local' : 'wsl'])
    },
  )

  it('gives no answer for a Linux folder until a WSL source gives somewhere to ask', async () => {
    const roots = ['C:\\Users\\ada\\logs']
    const host = new RoutedScanHost(() => roots, (command, args) => {
      if (command === 'wsl_sources') return Promise.resolve([{ kind: 'wsl', distro: 'Test', home: '/home/ada', isDefault: true, running: true, roots: [] }])
      const cwds = args?.['cwds']
      if (command !== 'git_common_dirs' || !Array.isArray(cwds)) return Promise.reject(new Error('unexpected command'))
      return Promise.resolve({ dirs: cwds.map((cwd: unknown) => `${String(cwd)}/.git`), elapsedMs: 1 })
    })
    const cwd = absPath('/home/ada/alpha')
    expect(await host.gitCommonDirs([cwd])).toEqual([false])
    roots.push('\\\\wsl.localhost\\Test\\home\\ada\\.claude\\projects')
    expect(await host.gitCommonDirs([cwd])).toEqual(['/home/ada/alpha/.git'])
  })

  it.each(['machine_name', 'wsl_sources'])('propagates a rejected %s request through the Tauri adapter', async (failed) => {
    const host = tauriServices((command) => command === failed
      ? Promise.reject(new Error('discovery unavailable'))
      : Promise.resolve(command === 'machine_name' ? null : []))
    await expect(host.sourceDefaults()).rejects.toThrow('discovery unavailable')
  })

  it('rejects incomplete discovery of a running distro but skips a stopped distro', async () => {
    const distro = { distro: 'Fixture', home: null, isDefault: true, running: true, roots: [] }
    const host = (running: boolean) => tauriServices((command) => Promise.resolve(
      command === 'machine_name' ? null : command === 'local_roots' ? [] : [{ ...distro, running }],
    ))
    await expect(host(true).sourceDefaults()).rejects.toThrow('running WSL distro')
    await expect(host(false).sourceDefaults()).resolves.toEqual({ machineName: null, roots: [] })
  })

  it('accepts a successful empty Tauri probe without a machine name', async () => {
    const host = tauriServices((command) => Promise.resolve(command === 'machine_name' ? null : []))
    await expect(host.sourceDefaults()).resolves.toEqual({ machineName: null, roots: [] })
  })

  it("starts a Mac with the default folders its home holds, each on this computer", async () => {
    const at = (runner: string, below: string, exists: boolean) => ({ runner, path: `/Users/ada/${below}`, exists })
    const roots = [at('claude_code', '.claude/projects', true), at('codex', '.codex/sessions', false), at('agy', '.gemini/antigravity-cli', true)]
    const host = tauriServices((command) => Promise.resolve(command === 'machine_name' ? 'Ada MacBook' : command === 'local_roots' ? roots : []))
    const defaults = await host.sourceDefaults()
    expect(defaults).toEqual({
      machineName: 'Ada MacBook',
      roots: [
        { path: '/Users/ada/.claude/projects', runner: 'claude_code', host: { kind: 'local' } },
        { path: '/Users/ada/.gemini/antigravity-cli', runner: 'agy', host: { kind: 'local' } },
      ],
    })
    // The worker reads the same list from the bridge's message.
    expect(asDefaults(structuredClone(defaults))).toEqual(defaults)
  })

  it('saves a folder with a Mac path as one on this computer, and reads it back', async () => {
    const { defaults } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const root = defaults[0]
    if (root === undefined) throw new Error('no fixture root')
    const h = launch(services([], disk))
    await h.service.idle()
    expect(await h.client.addSource({ rootPath: absPath(root.path), label: null })).toMatchObject({ ok: true })
    await h.service.idle()
    const read = readSourcesConfig(disk.config)
    expect(read.state === 'loaded' ? read.config.sources.map((s) => s.host) : []).toEqual([{ kind: 'local' }])
  })

  it('groups defaults by distro when more than one supplies folders', async () => {
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const roots = home().defaults.map((root, i) => ({
      ...root, host: { kind: 'wsl' as const, distro: i === 0 ? 'First' : 'Second', home: '/fixture' },
    }))
    const h = launch(services(roots, disk))
    await h.service.idle()
    expect((await view(h)).sources.map((s) => s.label)).toEqual(['First', 'Second', 'Second'])
  })

  it('a fresh profile starts with the defaults, scans them on launch, and lists them with their counts', async () => {
    const { defaults } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const h = launch(services(defaults, disk))
    await h.next('scan-finished', 0)
    await h.service.idle()

    const v = await view(h)
    expect(v.sources.map((s) => s.runner)).toEqual(['claude_code', 'codex', 'agy'])
    expect(v.sourceLabelCount).toBe(1)
    for (const s of v.sources) {
      expect(s).toMatchObject({ label: MACHINE, status: 'ok', id: sourceIdOf(s.rootPath) })
      expect(s.fileCount).toBeGreaterThan(0)
      expect(s.totalBytes).toBeGreaterThan(0)
      expect(s.minStartedAt).not.toBeNull()
      expect(s.maxEndedAt).not.toBeNull()
      expect(s.lastScannedAt).not.toBeNull()
    }
    const snapshot = scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot)))
    if (snapshot === null) throw new Error('the scan did not save an index snapshot')
    expect(v.storagePolicy).toMatchObject({
      keepCopy: false,
      estimatedCopyBytes: copyPlanOf(snapshot, v.sources, [], []).estimatedCopyBytes,
    })
    expect(h.notes.find((n) => n.kind === 'sources-loaded')).toMatchObject({ state: 'none', added: 3, sources: 3 })
    expect(readSourcesConfig(disk.config)).toMatchObject({ state: 'loaded', config: { sources: [{}, {}, {}] } })
  })

  it('addSource scans the folder; the same folder is source-exists; one inside is source-overlaps', async () => {
    const { defaults, fixture, root } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const h = launch(services(defaults, disk, new Set([join(root, 'exports')])))
    await h.next('scan-finished', 0)
    await h.service.idle()
    const runsBefore = h.service.runCount

    const from = h.seen.length
    const added = await h.client.addSource({ rootPath: absPath(fixture), label: null })
    if (!added.ok) throw new Error(JSON.stringify(added.error))
    expect(added.value.source).toMatchObject({ id: sourceIdOf(fixture), runner: 'mixed', label: MACHINE, status: 'scanning' })
    expect(added.value.scan.sourceIds).toEqual([sourceIdOf(fixture)])
    await h.next('scan-finished', from)
    expect(h.seen.slice(from).map((e) => e.kind)).toContain('sources-changed')
    expect(h.service.runCount).toBeGreaterThan(runsBefore)
    const fixtureView = (await view(h)).sources.find((s) => s.id === sourceIdOf(fixture))
    expect(fixtureView?.fileCount).toBeGreaterThan(0)

    expect(await h.client.addSource({ rootPath: absPath(`${fixture}/`), label: 'again' })).toEqual({
      ok: false,
      error: { kind: 'source-exists', sourceId: sourceIdOf(fixture) },
    })
    expect(await h.client.addSource({ rootPath: absPath(join(fixture, '2026')), label: null })).toEqual({
      ok: false,
      error: { kind: 'source-overlaps', sourceId: sourceIdOf(fixture), path: fixture },
    })
    expect(await h.client.addSource({ rootPath: absPath(join(root, 'nowhere')), label: null })).toMatchObject({
      ok: false,
      error: { kind: 'source-unreadable', reason: 'not-found' },
    })
    expect(await h.client.addSource({ rootPath: absPath(join(root, 'exports')), label: null })).toMatchObject({
      ok: false,
      error: { kind: 'source-overlaps' },
    })
    expect(await h.client.addSource({ rootPath: absPath(fixture), label: ' ' })).toMatchObject({
      ok: false,
      error: { kind: 'invalid-request', field: 'label' },
    })
    expect((await view(h)).sources).toHaveLength(4)
  })

  it('a folder the reader cannot list is source-unreadable, and is not saved', async () => {
    const { defaults, root } = home()
    const locked = join(root, 'locked')
    mkdirSync(locked)
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const h = launch(services(defaults, disk, new Set([locked])))
    await h.service.idle()
    expect(await h.client.addSource({ rootPath: absPath(locked), label: null })).toMatchObject({
      ok: false,
      error: { kind: 'source-unreadable', reason: 'permission-denied' },
    })
    expect((await view(h)).sources).toHaveLength(3)
  })

  it('relabelSource changes every run of the source, sends index-changed, and survives a restart', async () => {
    const { defaults } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const h = launch(services(defaults, disk))
    await h.service.idle()
    const codex = (await view(h)).sources.find((s) => s.runner === 'codex')
    if (codex === undefined) throw new Error('no codex source')

    const from = h.seen.length
    const reply = await h.client.relabelSource({ sourceId: codex.id, label: 'studio' })
    expect(reply).toMatchObject({ ok: true, value: { id: codex.id, label: 'studio' } })
    const changed = await h.next('index-changed', from)
    expect(changed).toMatchObject({ kind: 'index-changed' })
    expect(changed.kind === 'index-changed' && Array.isArray(changed.runIds) ? changed.runIds.length : 0).toBeGreaterThan(0)
    expect(h.seen.slice(from).map((e) => e.kind)).toContain('sources-changed')
    expect((await view(h)).sourceLabelCount).toBe(2)
    await h.service.idle()
    await new Promise((r) => setTimeout(r, 20))
    expect(labelsIn(disk, codex.id)).toEqual(['studio'])

    expect(await h.client.relabelSource({ sourceId: codex.id, label: 'studio ' })).toMatchObject({ ok: false, error: { kind: 'invalid-request' } })
    expect(await h.client.relabelSource({ sourceId: 'src-0000000000000000' as SourceId, label: 'x' })).toMatchObject({
      ok: false,
      error: { kind: 'not-found', what: 'source' },
    })

    // A restart: a new worker over the same config and snapshot.
    const again = launch(services(defaults, disk))
    await again.next('scan-finished', 0)
    const after = (await view(again)).sources.find((s) => s.id === codex.id)
    expect(after?.label).toBe('studio')
    await again.service.idle()
    expect(labelsIn(disk, codex.id)).toEqual(['studio'])
  })

  it('removeSource drops its runs, leaves the folder alone, and a restart does not bring it back', async () => {
    const { defaults, fixture } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const h = launch(services(defaults, disk))
    await h.service.idle()
    const added = await h.client.addSource({ rootPath: absPath(fixture), label: 'team' })
    if (!added.ok) throw new Error(JSON.stringify(added.error))
    await h.service.idle()
    const before = h.service.runCount
    const filesBefore = [...filesUnder(fixture)].length

    const from = h.seen.length
    const removed = await h.client.removeSource({ sourceId: added.value.source.id, deleteStoredCopy: false })
    if (!removed.ok) throw new Error(JSON.stringify(removed.error))
    expect(removed.value.freedBytes).toBe(0)
    expect(removed.value.removedRunCount).toBeGreaterThan(0)
    expect(h.service.runCount).toBe(before - removed.value.removedRunCount)
    expect(await h.next('index-changed', from)).toMatchObject({ kind: 'index-changed' })
    expect([...filesUnder(fixture)].length).toBe(filesBefore)
    expect((await view(h)).sources.map((s) => s.id)).not.toContain(added.value.source.id)
    expect(await h.client.removeSource({ sourceId: added.value.source.id, deleteStoredCopy: true })).toMatchObject({
      ok: false,
      error: { kind: 'not-found' },
    })
    expect(await h.client.removeSource({ sourceId: added.value.source.id } as never)).toMatchObject({
      ok: false,
      error: { kind: 'invalid-request', field: 'deleteStoredCopy' },
    })

    await h.service.idle()
    await new Promise((r) => setTimeout(r, 20))
    const again = launch(services(defaults, disk))
    await again.service.idle()
    expect((await view(again)).sources).toHaveLength(3)
    expect(again.service.runCount).toBe(before - removed.value.removedRunCount)
  })

  it('removeSource refuses while a scan reads the source', async () => {
    const { defaults } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const h = launch(services(defaults, disk))
    const started = await h.next('scan-started', 0)
    const first = started.kind === 'scan-started' ? started.sourceIds[0] : undefined
    if (first === undefined) throw new Error('no source in the launch scan')
    const reply = await h.client.removeSource({ sourceId: first, deleteStoredCopy: false })
    // The fixture scan is quick: it either refuses, or the scan had already read everything.
    if (!reply.ok) expect(reply.error).toMatchObject({ kind: 'scan-running', scanId: started.kind === 'scan-started' ? started.scanId : '' })
    await h.service.idle()
  })

  it.each(['git timed out', 'git is not installed or not on PATH'])(
    'retries both sibling repositories through the desktop bridge after a reload when %s',
    async (failure) => {
      const { root, defaults } = home()
      const used = defaults.filter((d) => d.runner === 'claude_code' || d.runner === 'codex')
      const repos = ['C:/projects/alpha', 'C:/projects/beta'] as const
      const cwds = ['C:/trees/alpha', 'C:/trees/beta']
      for (const [i, folder] of ['.claude', '.codex'].entries()) {
        for (const file of filesUnder(join(root, folder))) {
          writeFileSync(file, readFileSync(file, 'utf8').replaceAll(JSON.stringify(REPO), JSON.stringify(cwds[i])))
        }
      }
      const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
      const snapshot = () => scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot)))
      let down = true
      const asked: string[] = []
      const host = new RoutedScanHost(() => [], (command, args) => {
        const batch = args?.['cwds']
        if (command !== 'git_common_dirs' || !Array.isArray(batch)) return Promise.reject(new Error('unexpected command'))
        asked.push(...batch.map(String))
        if (down) return Promise.reject(new Error(failure))
        return Promise.resolve({ dirs: batch.map((cwd: unknown) => `${String(cwd).replace('/trees/', '/projects/')}/.git`), elapsedMs: 1 })
      })
      const start = () => launch({ ...services(used, disk), gitCommonDirs: (cwds) => host.gitCommonDirs(cwds) }).service.idle()
      await start()
      expect(asked.sort()).toEqual(cwds)
      const before = snapshot()
      expect(before?.entries).toHaveLength(2)
      expect(before?.projects.flatMap((p) => p.worktreePaths)).toEqual([])

      down = false
      asked.length = 0
      await start()
      expect(asked.sort()).toEqual(cwds)
      const after = snapshot()
      expect(after?.entries).toHaveLength(2)
      expect(after?.entries.find((e) => e.runner === 'claude_code')?.projectId).toBe(repos[0])
      expect(after?.entries.find((e) => e.runner === 'codex')?.projectId).toBe(repos[1])
      expect(after?.projects.flatMap((p) => p.worktreePaths).sort()).toEqual(cwds)
    },
  )

  it('copies through the storage disk, previews matching bytes, deletes exclusions, and removes one source copy', async () => {
    const { defaults, fixture, root } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const storageRoot = join(root, 'app-data', 'storage')
    let opened: CopyStore | undefined
    const deleteControl: { blockedPath?: AbsPath } = {}
    let markDeleteStarted: (() => void) | undefined
    let releaseDelete: (() => void) | undefined
    const deleteStarted = new Promise<void>((resolve) => { markDeleteStarted = resolve })
    const deleteGate = new Promise<void>((resolve) => { releaseDelete = resolve })
    const baseDisk = nodeStorageDisk()
    const storageDisk: StorageDisk = {
      ...baseDisk,
      removeFile: async (path) => {
        if (path === deleteControl.blockedPath) {
          markDeleteStarted?.()
          await deleteGate
        }
        await baseDisk.removeFile(path)
      },
    }
    const copies = async (): Promise<CopyStore> => {
      opened ??= await CopyStore.open(storageDisk, absPath(storageRoot))
      return opened
    }
    const h = launch(services(defaults, disk), copies)
    await h.service.idle()

    const enabled = await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: [], purgeStoredCopy: false })
    expect(enabled).toMatchObject({ ok: true, value: { keepCopy: true } })
    await h.service.idle()
    if (opened === undefined) throw new Error('the app did not open its storage disk')
    const stored = opened.copies().filter((row) => row.complete)
    expect(stored.length).toBeGreaterThan(0)
    expect(stored.every((row) => row.stored.startsWith('sources/'))).toBe(true)
    const storedView = await view(h)
    expect(storedView.storagePolicy.storedCopyBytes).toBe(stored.reduce((n, row) => n + row.sizeBytes, 0))
    expect(storedView.storedCopyBytesBySource).toEqual(Object.fromEntries(
      [...new Set(stored.map((row) => row.sourceId))].map((id) => [id, stored.filter((row) => row.sourceId === id).reduce((n, row) => n + row.sizeBytes, 0)]),
    ))

    const pattern = stored[0]?.original
    if (pattern === undefined) throw new Error('no copied file to preview')
    const preview = await h.client.previewStoragePolicy({ excludePatterns: [pattern] })
    if (!preview.ok) throw new Error(JSON.stringify(preview.error))
    const beforeDelete = opened.matching([pattern], scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot))) ?? undefined)
    expect(preview.value).toEqual({ matchCount: beforeDelete.files, matchBytes: beforeDelete.bytes })
    expect(opened.copies().filter((row) => row.complete)).toHaveLength(stored.length)
    expect(beforeDelete.stored.length).toBeGreaterThan(0)

    const firstMatch = beforeDelete.stored[0]
    if (firstMatch === undefined) throw new Error('the matched copy did not have a stored path')
    deleteControl.blockedPath = absPath(resolve(storageRoot, firstMatch))
    const changed = await h.client.setStoragePolicy({ keepCopy: true, excludePatterns: [pattern], purgeStoredCopy: false })
    expect(changed).toMatchObject({ ok: true, value: { excludePatterns: [pattern] } })
    await deleteStarted
    expect(opened.copies().some((row) => beforeDelete.stored.includes(row.stored))).toBe(true)
    const eventsBeforeRelease = h.seen.length
    releaseDelete?.()
    await h.service.idle()
    expect(h.seen.slice(eventsBeforeRelease).some((event) => event.kind === 'sources-changed')).toBe(true)
    expect(opened.copies().some((row) => beforeDelete.stored.includes(row.stored))).toBe(false)
    expect((await view(h)).storagePolicy.storedCopyBytes).toBe(stored.reduce((n, row) => n + row.sizeBytes, 0) - beforeDelete.bytes)

    const retained = opened.copies().find((row) => row.complete)
    if (retained === undefined) throw new Error('no copy to retain during source removal')
    const retainedSourceCopies = opened.copies().filter((row) => row.sourceId === retained.sourceId)
    const retainedSource = await h.client.removeSource({ sourceId: retained.sourceId, deleteStoredCopy: false })
    expect(retainedSource).toMatchObject({ ok: true, value: { freedBytes: 0 } })
    await h.service.idle()
    expect(opened.copies().filter((row) => row.sourceId === retained.sourceId)).toEqual(retainedSourceCopies)

    const target = opened.copies().find((row) => row.complete && row.sourceId !== retained.sourceId)
    if (target === undefined) throw new Error('no remaining stored source to remove')
    const sourceBytes = opened.copies().filter((row) => row.complete && row.sourceId === target.sourceId).reduce((n, row) => n + row.sizeBytes, 0)
    const removed = await h.client.removeSource({ sourceId: target.sourceId, deleteStoredCopy: true })
    expect(removed).toMatchObject({ ok: true, value: { freedBytes: sourceBytes } })
    await h.service.idle()
    expect(opened.copies().some((row) => row.sourceId === target.sourceId)).toBe(false)
    expect(opened.copies().some((row) => row.complete && row.sourceId !== target.sourceId)).toBe(true)

    const remainingBytes = opened.storedCopyBytes
    const stopped = await h.client.setStoragePolicy({ keepCopy: false, excludePatterns: [pattern], purgeStoredCopy: false })
    expect(stopped).toMatchObject({ ok: true, value: { keepCopy: false, storedCopyBytes: remainingBytes } })
    expect(readSourcesConfig(disk.config)).toMatchObject({ state: 'loaded', config: { storagePolicy: { keepCopy: false, excludePatterns: [pattern] } } })
    expect(opened.storedCopyBytes).toBe(remainingBytes)
    const added = await h.client.addSource({ rootPath: absPath(fixture), label: 'team' })
    if (!added.ok) throw new Error(JSON.stringify(added.error))
    await h.service.idle()
    expect(opened.copies().some((row) => row.sourceId === added.value.source.id)).toBe(false)

    const purged = await h.client.setStoragePolicy({ keepCopy: false, excludePatterns: [pattern], purgeStoredCopy: true })
    expect(purged).toMatchObject({ ok: true, value: { keepCopy: false } })
    await h.service.idle()
    expect(opened.storedCopyBytes).toBe(0)
  })

  it.each(['rows', 'git', 'rows, sent as no list', 'git, for one folder'] as const)(
    'a failed lookup in the window (%s) reaches the index: the project keeps its place, and the next rescan puts its runs back',
    async (failed) => {
      const { root, defaults } = home()
      const anchor = join(root, '.claude', 'projects', '-home-dev-projects-anchor', '00000000-0000-4000-8000-000000000301.jsonl')
      const main = readFileSync(join(FIXTURES, 'claude', '-home-dev-projects-example-app', '00000000-0000-4000-8000-000000000101.jsonl'), 'utf8')
      mkdirSync(dirname(anchor), { recursive: true })
      writeFileSync(anchor, main.replaceAll('000000000101', '000000000301').replaceAll(JSON.stringify(REPO), JSON.stringify('/home/dev/projects/anchor')).replaceAll('2026-11-20', '2026-11-18'))
      // Only Antigravity and Codex runs are left in the project off the origin, each filed there by a lookup.
      const live = '/home/dev/projects/looked-up'
      for (const path of filesUnder(join(root, '.codex'))) {
        writeFileSync(path, readFileSync(path, 'utf8').replaceAll(JSON.stringify(REPO), JSON.stringify(`${live}-wt`)))
      }
      const used = failed.startsWith('rows') ? defaults.filter((d) => d.runner !== 'codex') : defaults.filter((d) => d.runner !== 'agy')
      const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
      let down = false
      const window: ReaderHostServices = {
        ...services(used, disk),
        gitCommonDirs: (cwds) => {
          if (down && failed === 'git') return Promise.reject(new Error('wsl.exe could not start'))
          return Promise.resolve(cwds.map((c) => (c === `${live}-wt` ? (down && failed.startsWith('git') ? false : absPath(`${live}/.git`)) : absPath(`${c}/.git`))))
        },
        agySummaries: () => {
          if (!down || !failed.startsWith('rows')) return Promise.resolve(AGY_ROWS.map((r) => ({ ...r, workspaceUris: [`file://${live}`] })))
          return failed === 'rows' ? Promise.reject(new Error('the database is locked')) : Promise.resolve(null as never)
        },
      }
      const slots = (): Record<string, unknown> =>
        Object.fromEntries((scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot)))?.layout ?? []).map((r) => [r.projectId, { x: r.x, y: r.y }]))
      const h = launch(window)
      await h.service.idle()
      const before = slots()
      expect(before['/home/dev/projects/anchor']).toEqual({ x: 0, y: 0 })
      expect(before[live]).toBeDefined()

      rmSync(anchor)
      down = true
      await h.client.rescanSources({ sourceIds: null, mode: 'full' })
      await h.service.idle()
      expect(slots()[live]).toEqual(before[live])

      down = false
      await h.client.rescanSources({ sourceIds: null, mode: 'incremental' })
      await h.service.idle()
      const { '/home/dev/projects/anchor': gone, ...kept } = before
      expect(gone).toBeDefined()
      expect(slots()).toEqual(kept)
    },
  )

  it.each(['its source is removed', 'its original is deleted'] as const)(
    'a project whose log is also in a second source keeps its place when %s',
    async (gone) => {
      const { root, defaults } = home()
      const main = readFileSync(join(FIXTURES, 'claude', '-home-dev-projects-example-app', '00000000-0000-4000-8000-000000000101.jsonl'), 'utf8')
      const put = (folder: string, session: string, project: string, day: string): string => {
        const path = join(root, folder, `-home-dev-projects-${project}`, `00000000-0000-4000-8000-000000000${session}.jsonl`)
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, main.replaceAll('000000000101', `000000000${session}`).replaceAll(JSON.stringify(REPO), JSON.stringify(`/home/dev/projects/${project}`)).replaceAll('2026-11-20', day))
        return path
      }
      const anchor = put('.claude/projects', '301', 'anchor', '2026-11-18')
      put('logs', '303', 'kept', '2026-11-19')
      const original = put('logs', '302', 'live', '2026-11-20')
      put('backup', '302', 'live', '2026-11-20')
      const live = '/home/dev/projects/live'
      const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
      const h = launch(services(defaults, disk))
      await h.service.idle()
      const add = async (folder: string): Promise<SourceId> => {
        const added = await h.client.addSource({ rootPath: absPath(join(root, folder)), label: null })
        if (!added.ok) throw new Error(JSON.stringify(added.error))
        await h.service.idle()
        return added.value.source.id
      }
      const logs = await add('logs')
      await add('backup')
      const centers = async (): Promise<Record<string, unknown>> => {
        const reply = await h.client.getIndexView({ range: 'all', brush: null, asOf: instant(Date.parse('2026-12-03T12:00:00Z')), timeZone: 'UTC', hiddenSourceLabels: [], filters: [] })
        if (!reply.ok) throw new Error(JSON.stringify(reply.error))
        return Object.fromEntries(reply.value.projectGalaxies.map(({ project }) => [project.id, project.galaxyCenter]))
      }
      const before = await centers()
      expect(before['/home/dev/projects/anchor']).toEqual({ x: 0, y: 0 })
      expect(before[live]).toBeDefined()

      rmSync(anchor)
      if (gone === 'its source is removed') {
        const removed = await h.client.removeSource({ sourceId: logs, deleteStoredCopy: false })
        if (!removed.ok) throw new Error(JSON.stringify(removed.error))
      } else rmSync(original)
      for (const mode of ['incremental', 'full'] as const) {
        await h.client.rescanSources({ sourceIds: null, mode })
        await h.service.idle()
        const after = await centers()
        expect(after[live]).toEqual(before[live])
        expect(after['/home/dev/projects/anchor']).toBeUndefined()
      }
    },
  )

  it.each([false, true])('saves slots released by removing the last missing source (relaunch: %s)', async (relaunch) => {
    const { defaults } = home()
    const source = defaults.find((candidate) => candidate.runner === 'claude_code')
    if (source === undefined) throw new Error('No Claude Code fixture source')
    const live = join(source.path, '-home-dev-projects-example-app', '00000000-0000-4000-8000-000000000101.jsonl')
    const log = readFileSync(live, 'utf8')
    const earlier = join(source.path, '-home-dev-projects-anchor', '00000000-0000-4000-8000-000000000301.jsonl')
    mkdirSync(dirname(earlier), { recursive: true })
    writeFileSync(earlier, log.replaceAll('000000000101', '000000000301').replaceAll(REPO, '/home/dev/projects/anchor').replaceAll('2026-11-20', '2026-11-18'))

    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const saved = () => scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot)))
    const h = launch(services([source], disk))
    await h.service.idle()
    const before = saved()?.layout
    expect(before).toHaveLength(2)
    expect(before?.find((slot) => slot.projectId === REPO)).not.toMatchObject({ x: 0, y: 0 })

    rmSync(source.path, { recursive: true })
    await h.client.rescanSources({ sourceIds: null, mode: 'full' })
    await h.service.idle()
    expect(saved()).toMatchObject({ entries: [], files: [], layout: before })
    expect(await h.client.removeSource({ sourceId: sourceIdOf(source.path), deleteStoredCopy: false })).toMatchObject({
      ok: true, value: { removedRunCount: 0 },
    })
    await h.service.idle()
    expect(saved()?.layout).toEqual([])

    const active = relaunch ? launch(services([], disk)) : h
    await active.service.idle()
    expect((await view(active)).sources).toHaveLength(0)
    expect(saved()?.layout).toEqual([])
    mkdirSync(dirname(live), { recursive: true })
    writeFileSync(live, log)
    expect(await active.client.addSource({ rootPath: absPath(source.path), label: null })).toMatchObject({ ok: true })
    await active.service.idle()
    expect(saved()?.layout).toEqual([{ projectId: REPO, x: 0, y: 0 }])
  })

  it('cancelling during the final source stat keeps the saved slot until a completed scan', async () => {
    const { defaults } = home()
    const source = defaults.find((candidate) => candidate.runner === 'claude_code')
    if (source === undefined) throw new Error('No Claude Code fixture source')
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const base = services([source], disk)
    let entered = (): void => undefined
    let resume = (): void => undefined
    const paused = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { resume = resolve })
    let pause = false
    const h = launch({
      ...base,
      async stat(path) {
        if (pause && path === source.path) {
          entered()
          await gate
        }
        return base.stat(path)
      },
    })
    const saved = () => scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot)))
    await h.service.idle()
    const before = saved()?.layout
    expect(before).toHaveLength(1)
    for (const path of filesUnder(source.path)) rmSync(path)
    pause = true
    const scan = await h.client.rescanSources({ sourceIds: null, mode: 'full' })
    if (!scan.ok) throw new Error(JSON.stringify(scan.error))
    await paused
    const cancelled = h.client.cancelScan({ scanId: scan.value.scanId })
    // A reply to this later message confirms that the worker has handled the cancel request.
    await h.client.getScanStatus({})
    resume()
    expect(await cancelled).toMatchObject({ ok: true, value: { cancelled: true } })
    await h.service.idle()
    expect(saved()?.entries).toHaveLength(0)
    expect(saved()?.layout).toEqual(before)

    pause = false
    await h.client.rescanSources({ sourceIds: null, mode: 'full' })
    await h.service.idle()
    expect(saved()?.layout).toEqual([])
  })

  it('preserves custom labels when a reload cannot read the source list and scans held folders', async () => {
    const { defaults } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const host = services(defaults, disk)
    const first = launch(host)
    await first.service.idle()
    const saved = readSourcesConfig(disk.config)
    if (saved.state !== 'loaded') throw new Error('no config')
    const labels = ['Orchard', 'Meadow', 'Grove']
    disk.config = encodeSourcesConfig({
      ...saved.config,
      sources: saved.config.sources.map((source, i) => ({ ...source, label: labels[i] ?? source.label })),
    })
    const before = disk.config.slice()

    const reloaded = launch({
      ...host,
      readSourcesConfig: () => Promise.reject(new Error('the disk is busy')),
    })
    await reloaded.next('scan-finished', 0)
    await reloaded.service.idle()
    expect(reloaded.notes.find((note) => note.kind === 'sources-loaded')).toMatchObject({
      state: 'unreadable', adopted: 3,
    })
    const after = readSourcesConfig(disk.config)
    expect(after.state === 'loaded' ? after.config.sources.map((source) => source.label) : []).toEqual(labels)
    expect(disk.config).toEqual(before)
  })

  it('a source list that cannot be read once moves no galaxy at the launch after', async () => {
    const { root, defaults } = home()
    const anchor = join(root, '.claude', 'projects', '-home-dev-projects-anchor', '00000000-0000-4000-8000-000000000301.jsonl')
    const main = readFileSync(join(FIXTURES, 'claude', '-home-dev-projects-example-app', '00000000-0000-4000-8000-000000000101.jsonl'), 'utf8')
    mkdirSync(dirname(anchor), { recursive: true })
    writeFileSync(anchor, main.replaceAll('000000000101', '000000000301').replaceAll(JSON.stringify(REPO), JSON.stringify('/home/dev/projects/anchor')).replaceAll('2026-11-20', '2026-11-18'))
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const layout = (): unknown => scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot)))?.layout
    await launch(services(defaults, disk)).service.idle()
    const before = scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(disk.snapshot)))?.layout ?? []
    expect(before.length).toBeGreaterThan(1)
    rmSync(anchor)

    // The window still holds one folder when the worker restarts and cannot read the list.
    const codex = defaults.find((d) => d.runner === 'codex')
    if (codex === undefined) throw new Error('missing Codex fixture root')
    const host = services(defaults, disk)
    await host.openFolder(absPath(codex.path), codex.runner)
    const during = launch({ ...host, readSourcesConfig: () => Promise.reject(new Error('the disk is busy')) })
    await during.next('scan-finished', 0)
    await during.service.idle()
    expect(during.notes.find((n) => n.kind === 'sources-loaded')).toMatchObject({ state: 'unreadable', sources: 1 })
    expect(layout()).toEqual(before)
    // The list on disk is still the person's.
    const kept = readSourcesConfig(disk.config)
    expect(kept.state === 'loaded' ? kept.config.sources.length : 0).toBe(3)

    await launch(services(defaults, disk)).service.idle()
    expect(layout()).toEqual(before.filter((r) => r.projectId !== '/home/dev/projects/anchor'))
  })

  it('a launch drops the runs of a source that is no longer saved', async () => {
    const { defaults } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const h = launch(services(defaults, disk))
    await h.service.idle()
    const all = h.service.runCount
    const saved = readSourcesConfig(disk.config)
    if (saved.state !== 'loaded') throw new Error('no config')
    const codex = saved.config.sources.find((s) => s.runner === 'codex')
    disk.config = encodeSourcesConfig({ ...saved.config, sources: saved.config.sources.filter((s) => s.runner !== 'codex') })

    const again = launch(services(defaults, disk))
    await again.service.idle()
    const loaded = again.notes.find((n) => n.kind === 'sources-loaded')
    expect(loaded).toMatchObject({ state: 'loaded', sources: 2, added: 0 })
    expect(loaded?.kind === 'sources-loaded' ? loaded.pruned : 0).toBeGreaterThan(0)
    expect(again.service.runCount).toBeLessThan(all)
    expect((await view(again)).sources.map((s) => s.id)).not.toContain(codex?.id)
  })
})

describe('getRecordView', () => {
  const ALL = { range: 'all', brush: null, asOf: instant(Date.parse('2026-12-03T12:00:00Z')), timeZone: 'UTC', hiddenSourceLabels: [], filters: [] } as const

  it('opens every fixture run with the counts its index row holds, and its folded project', async () => {
    const { defaults } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const h = launch(services(defaults, disk))
    await h.next('scan-finished', 0)
    await h.service.idle()
    const index = await h.client.getIndexView(ALL)
    if (!index.ok) throw new Error(JSON.stringify(index.error))
    const rows = index.value.projectGalaxies.flatMap((g) => g.runs.map((r) => r.row))
    expect(rows.length).toBeGreaterThanOrEqual(3)
    for (const row of rows) {
      const reply = await h.client.getRecordView({ runId: row.runId })
      if (!reply.ok) throw new Error(`${row.runId}: ${JSON.stringify(reply.error)}`)
      const { run, project, firstPage, playbackMode } = reply.value
      expect({ steps: run.stepCount, subAgents: run.subAgentCount, turns: run.turnCount, waits: run.waitCount, tokens: run.tokensTotal, cost: run.costEstimate }, row.runId).toEqual({
        steps: row.stepCount,
        subAgents: row.subAgentCount,
        turns: row.turnCount,
        waits: row.waitCount,
        tokens: row.tokensTotal,
        cost: row.costEstimate,
      })
      expect(project.id).toBe(row.projectId)
      expect(firstPage.nextCursor).toBeNull()
      expect(firstPage.rows.filter((x) => x.kind === 'step')).toHaveLength(run.stepCount)
      expect(playbackMode).toBe('short')
    }
    const held = h.notes.filter((n) => n.kind === 'records-held')
    expect(held).toHaveLength(rows.length)
    expect(held.at(-1)?.runIds.length).toBe(Math.min(rows.length, 4))
  })

  it('gives log-file-missing with the index row when the root file is gone, and not-found for an unknown run', async () => {
    const { defaults } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const h = launch(services(defaults, disk))
    await h.next('scan-finished', 0)
    await h.service.idle()
    const index = await h.client.getIndexView(ALL)
    if (!index.ok) throw new Error(JSON.stringify(index.error))
    const row = index.value.projectGalaxies.flatMap((g) => g.runs.map((r) => r.row)).find((r) => r.runner === 'claude_code' && r.subAgentCount > 0)
    if (row === undefined) throw new Error('no Claude Code run with a sub-agent')
    rmSync(row.rootFilePath)
    expect(await h.client.getRecordView({ runId: row.runId })).toMatchObject({ ok: false, error: { kind: 'log-file-missing', runId: row.runId, path: row.rootFilePath, row } })
    expect(await h.client.getRecordView({ runId: runId('claude_code:00000000-0000-4000-8000-00000000ffff') })).toMatchObject({ ok: false, error: { kind: 'not-found', what: 'run' } })
  })
})

describe('getShareSummary', () => {
  it('gives the body of every fixture run, with all its steps and none of its text', async () => {
    const { defaults } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const h = launch(services(defaults, disk))
    await h.next('scan-finished', 0)
    await h.service.idle()
    const index = await h.client.getIndexView({ range: 'all', brush: null, asOf: instant(Date.parse('2026-12-03T12:00:00Z')), timeZone: 'UTC', hiddenSourceLabels: [], filters: [] })
    if (!index.ok) throw new Error(JSON.stringify(index.error))
    const rows = index.value.projectGalaxies.flatMap((g) => g.runs.map((r) => r.row))
    expect(rows.length).toBeGreaterThanOrEqual(3)
    for (const row of rows) {
      const reply = await h.client.getShareSummary({ runId: row.runId })
      if (!reply.ok) throw new Error(`${row.runId}: ${JSON.stringify(reply.error)}`)
      const { body } = reply.value
      const read = readShareSummary(JSON.parse(body))
      if (!read.ok) throw new Error(JSON.stringify(read.refusal))
      expect(canonicalOf(read.summary)).toBe(body)
      expect(read.summary.steps).toHaveLength(row.stepCount)
      for (const text of [row.title, row.projectName, row.rootFilePath, row.runId.split(':')[1] ?? '', '/home/']) if (text !== '') expect(body).not.toContain(text)
    }
    expect(await h.client.getShareSummary({ runId: runId('claude_code:00000000-0000-4000-8000-00000000ffff') })).toMatchObject({ ok: false, error: { kind: 'not-found' } })
  })
})

describe('getRecordSteps and getStepDetail', () => {
  const ALL = { range: 'all', brush: null, asOf: instant(Date.parse('2026-12-03T12:00:00Z')), timeZone: 'UTC', hiddenSourceLabels: [], filters: [] } as const

  async function ready() {
    const { defaults } = home()
    const disk: Disk = { config: new Uint8Array(0), snapshot: new Uint8Array(0) }
    const h = launch(services(defaults, disk))
    await h.next('scan-finished', 0)
    await h.service.idle()
    const index = await h.client.getIndexView(ALL)
    if (!index.ok) throw new Error(JSON.stringify(index.error))
    return { h, rows: index.value.projectGalaxies.flatMap((g) => g.runs.map((r) => r.row)) }
  }

  it('pages each run whole, by window and by session, and gives every step its detail', async () => {
    const { h, rows } = await ready()
    let edits = 0
    let outputs = 0
    for (const row of rows) {
      const view = await h.client.getRecordView({ runId: row.runId })
      if (!view.ok) throw new Error(JSON.stringify(view.error))
      const all = view.value.firstPage.rows
      // Two rows a page: the pages join up to the first page's rows, in order.
      const paged = []
      let cursor = null
      for (let n = 0; n < 1000; n += 1) {
        const page = await h.client.getRecordSteps({ runId: row.runId, window: null, sessionIds: null, cursor, limit: 2 })
        if (!page.ok) throw new Error(JSON.stringify(page.error))
        expect(page.value.totalInWindow).toBe(row.stepCount + row.waitCount)
        paged.push(...page.value.rows)
        cursor = page.value.nextCursor
        if (cursor === null) break
      }
      expect(paged).toEqual(all)
      // The main stream alone: the root's steps and every wait.
      const root = view.value.run.rootSession.id
      const main = await h.client.getRecordSteps({ runId: row.runId, window: null, sessionIds: [root], cursor: null, limit: 5000 })
      if (!main.ok) throw new Error(JSON.stringify(main.error))
      expect(main.value.rows).toEqual(all.filter((x) => x.kind === 'wait' || x.step.sessionId === root))
      // A window: the rows that start inside it.
      const first = all[0]
      if (first !== undefined) {
        const start = first.kind === 'step' ? first.step.startedAt : first.wait.startedAt
        const window = { start, end: instant(Number(start) + 60_000) }
        const inside = await h.client.getRecordSteps({ runId: row.runId, window, sessionIds: null, cursor: null, limit: 5000 })
        if (!inside.ok) throw new Error(JSON.stringify(inside.error))
        const at = (x: (typeof all)[number]): number => Number(x.kind === 'step' ? x.step.startedAt : x.wait.startedAt)
        expect(inside.value.rows).toEqual(all.filter((x) => at(x) >= Number(window.start) && at(x) < Number(window.end)))
        expect(inside.value.window).toEqual(window)
      }
      for (const x of all) {
        if (x.kind !== 'step') continue
        expect('outputPreview' in x.step).toBe(false)
        const detail = await h.client.getStepDetail({ runId: row.runId, stepId: x.step.id })
        if (!detail.ok) throw new Error(JSON.stringify(detail.error))
        expect(detail.value.id).toBe(x.step.id)
        expect(detail.value.category).toBe(x.step.category)
        if (detail.value.outputPreview !== null && detail.value.outputPreview !== undefined) outputs += 1
        // Narrows on category: an edit carries its diff, with no null check on the union.
        if (detail.value.category === 'Edit') {
          expect(typeof detail.value.diffPreview).toBe('string')
          edits += 1
        }
      }
    }
    expect(outputs).toBeGreaterThan(5)
    expect(edits).toBeGreaterThan(0)
  })

  it('refuses a limit out of range, a step of another run, and a run not open', async () => {
    const { h, rows } = await ready()
    const [a, b] = rows
    if (a === undefined || b === undefined) throw new Error('two runs needed')
    expect(await h.client.getRecordSteps({ runId: a.runId, window: null, sessionIds: null, cursor: null, limit: 5 })).toMatchObject({ ok: false, error: { kind: 'not-found', what: 'run' } })
    const va = await h.client.getRecordView({ runId: a.runId })
    const vb = await h.client.getRecordView({ runId: b.runId })
    if (!va.ok || !vb.ok) throw new Error('open failed')
    for (const limit of [0, 5001, 1.5]) {
      expect(await h.client.getRecordSteps({ runId: a.runId, window: null, sessionIds: null, cursor: null, limit })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'limit' } })
    }
    const other = vb.value.firstPage.rows.find((x) => x.kind === 'step')
    if (other?.kind !== 'step') throw new Error('no step')
    expect(await h.client.getStepDetail({ runId: a.runId, stepId: other.step.id })).toMatchObject({ ok: false, error: { kind: 'not-found', what: 'step' } })
  })

  it('gives stale-cursor for a cursor made before the file changed, and log-file-missing once it is gone', async () => {
    const { h, rows } = await ready()
    const row = rows.find((r) => r.runner === 'claude_code' && r.stepCount > 2)
    if (row === undefined) throw new Error('no Claude Code run')
    const view = await h.client.getRecordView({ runId: row.runId })
    if (!view.ok) throw new Error(JSON.stringify(view.error))
    const page = await h.client.getRecordSteps({ runId: row.runId, window: null, sessionIds: null, cursor: null, limit: 1 })
    if (!page.ok || page.value.nextCursor === null) throw new Error('no cursor')
    // Another window with the same cursor is a different request.
    const window = { start: instant(0), end: instant(Date.parse('2030-01-01T00:00:00Z')) }
    expect(await h.client.getRecordSteps({ runId: row.runId, window, sessionIds: null, cursor: page.value.nextCursor, limit: 1 })).toMatchObject({
      ok: false,
      error: { kind: 'invalid-request', field: 'cursor' },
    })
    // No path rides in the cursor.
    expect(page.value.nextCursor).not.toContain('/')
    const step = view.value.firstPage.rows.find((x) => x.kind === 'step')
    if (step?.kind !== 'step') throw new Error('no step')
    writeFileSync(row.rootFilePath, `${readFileSync(row.rootFilePath, 'utf8')}{"type":"summary","summary":"later"}\n`)
    const mark = h.seen.length
    const ticket = await h.client.rescanSources({ sourceIds: null, mode: 'incremental' })
    if (!ticket.ok) throw new Error(JSON.stringify(ticket.error))
    await h.next('scan-finished', mark)
    await h.service.idle()
    expect(await h.client.getRecordSteps({ runId: row.runId, window: null, sessionIds: null, cursor: page.value.nextCursor, limit: 1 })).toMatchObject({
      ok: false,
      error: { kind: 'stale-cursor', runId: row.runId },
    })
    // Its lines are where they were: the file only grew.
    expect(await h.client.getStepDetail({ runId: row.runId, stepId: step.step.id })).toMatchObject({ ok: true })
    rmSync(row.rootFilePath)
    expect(await h.client.getStepDetail({ runId: row.runId, stepId: step.step.id })).toMatchObject({ ok: false, error: { kind: 'log-file-missing', runId: row.runId } })
  })
})
