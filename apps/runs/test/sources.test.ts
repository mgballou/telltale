// Sources: the id rule, the saved config, the focus rule, and the four calls end to
// end through the worker's code, the bridge and `readerClient` over a Node `MessageChannel`,
// as `reader.test.ts` runs them. The folders are the package's fictional fixture runs,
// copied to a temp folder; Rust is a stand-in over Node's fs that opens folders as
// `add_source_folder` does and keeps the config bytes in memory.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { absPath, instant, runId, scanIndexSnapshotOf } from 'agent-logs'
import type { AbsPath, AgySummaryRow, FileStat, SourceId } from 'agent-logs'
import { afterEach, describe, expect, it } from 'vitest'

import type { ReaderClient, ReaderEvent, SourcesView } from '../src/reader/api'
import type { ListedEntry, Port, ReaderHostServices, SourceFolder } from '../src/reader/bridge'
import { serveBridge } from '../src/reader/bridge'
import { readerClient } from '../src/reader/client'
import type { ReaderNote, ReaderService } from '../src/reader/service'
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
import { defaultRootsOf, tauriServices } from '../src/reader/tauri-services'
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
function services(defaults: readonly DefaultRoot[], disk: Disk, denied: ReadonlySet<string> = new Set()): ReaderHostServices {
  let open: readonly SourceFolder[] = []
  const handlers: ((f: readonly SourceFolder[]) => void)[] = []
  const toStat = (s: { size: number; mtimeMs: number; isDirectory(): boolean }): FileStat => ({
    sizeBytes: s.size,
    mtimeMs: instant(Math.round(s.mtimeMs)),
    isDirectory: s.isDirectory(),
  })
  return {
    stat: async (path) => {
      try {
        return toStat(await stat(path))
      } catch {
        return null
      }
    },
    list: async (path): Promise<readonly ListedEntry[]> => {
      if (denied.has(path)) throw Object.assign(new Error('Access is denied'), { reason: 'permission-denied' })
      let entries
      try {
        entries = await readdir(path, { withFileTypes: true })
      } catch {
        throw Object.assign(new Error('not found'), { reason: 'not-found' })
      }
      return Promise.all(
        entries.map(async (e) => {
          const s = await stat(join(path, e.name))
          return { name: e.name, isDirectory: s.isDirectory(), sizeBytes: s.size, mtimeMs: Math.round(s.mtimeMs) }
        }),
      )
    },
    read: async (path, offset, length) => {
      const handle = await open_(path).catch((thrown: unknown) => {
        // Rust names the reason (`ReadError::of_io`), and the scan tells a missing file from a failed read by it.
        throw Object.assign(new Error(String(thrown)), { reason: existsSync(path) ? 'io' : 'not-found' })
      })
      try {
        const buffer = new Uint8Array(length)
        const { bytesRead } = await handle.read(buffer, 0, length, offset)
        return buffer.subarray(0, bytesRead)
      } finally {
        await handle.close()
      }
    },
    gitCommonDirs: (cwds: readonly AbsPath[]) => Promise.resolve(cwds.map((c) => (c.startsWith(REPO) ? absPath(`${REPO}/.git`) : null))),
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
      if (!existsSync(path) || !statSync(path).isDirectory()) return Promise.reject(new Error(NO_FOLDER))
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

function launch(s: ReaderHostServices): Harness {
  const { port1, port2 } = new MessageChannel()
  cleanups.push(() => {
    port1.close()
    port2.close()
  })
  const notes: ReaderNote[] = []
  const seen: ReaderEvent[] = []
  const windowSide = port2 as unknown as Port
  serveBridge(windowSide, s, (note) => notes.push(note))
  const client = readerClient(workerTransport(windowSide))
  const waiters: (() => void)[] = []
  client.subscribe((event) => {
    seen.push(event)
    for (const w of waiters.splice(0)) w()
  })
  const workerSide = port1 as unknown as Port
  const service = runReaderWorker(workerSide)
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
      expect(calls.includes('git_common_dirs')).toBe(mode !== 'local')
    },
  )

  it.each(['machine_name', 'wsl_sources'])('propagates a rejected %s request through the Tauri adapter', async (failed) => {
    const host = tauriServices((command) => command === failed
      ? Promise.reject(new Error('discovery unavailable'))
      : Promise.resolve(command === 'machine_name' ? null : []))
    await expect(host.sourceDefaults()).rejects.toThrow('discovery unavailable')
  })

  it('rejects incomplete discovery of a running distro but skips a stopped distro', async () => {
    const distro = { distro: 'Fixture', home: null, isDefault: true, running: true, roots: [] }
    const host = (running: boolean) => tauriServices((command) => Promise.resolve(
      command === 'machine_name' ? null : [{ ...distro, running }],
    ))
    await expect(host(true).sourceDefaults()).rejects.toThrow('running WSL distro')
    await expect(host(false).sourceDefaults()).resolves.toEqual({ machineName: null, roots: [] })
  })

  it('accepts a successful empty Tauri probe without a machine name', async () => {
    const host = tauriServices((command) => Promise.resolve(command === 'machine_name' ? null : []))
    await expect(host.sourceDefaults()).resolves.toEqual({ machineName: null, roots: [] })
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
    expect(v.storagePolicy).toMatchObject({ keepCopy: false, estimatedCopyBytes: v.sources.reduce((n, s) => n + s.totalBytes, 0) })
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
          return Promise.resolve(cwds.map((c) => (c === `${live}-wt` ? (down && failed.startsWith('git') ? false : absPath(`${live}/.git`)) : null)))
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
