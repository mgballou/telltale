// The window's half of the reader's bridge, over Tauri: the reader's file commands and
// snapshot commands in `src-tauri/src/reader.rs`, the host commands through
// `AppScanHost`, and the source folders and saved sources config of `src-tauri/src/sources.rs`.

import { invoke as tauriInvoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { absPath, instant, joinPath } from 'agent-logs'
import type { AbsPath, AgySummaryRow, FileStat, StorageDisk } from 'agent-logs'

import type { ListedEntry, ReadRequest, ReaderHostServices, SourceFolder } from './bridge'
import { asFolders, asListing } from './bridge'
import type { GitAnswer, Invoke, SourceHost, WslSource } from './host'
import type { DefaultRoot, SourceDefaults } from './sources/config'
import { AppScanHost, hostOfRoot, localRoots, wslSources } from './host'
import { isLocalPath } from './sources/id'
import { isObject } from './wire'

function bytesOf(v: unknown): Uint8Array {
  if (v instanceof ArrayBuffer) return new Uint8Array(v)
  if (v instanceof Uint8Array) return v
  if (Array.isArray(v)) return Uint8Array.from(v.filter((n): n is number => typeof n === 'number'))
  return new Uint8Array(0)
}

/** `invoke`, which also takes raw bytes as the body (`reader_snapshot_write`). */
export type RawInvoke = (command: string, args?: Record<string, unknown> | Uint8Array) => Promise<unknown>

function statOf(v: unknown): FileStat | null {
  if (!isObject(v)) return null
  const { sizeBytes, mtimeMs, isDirectory } = v
  if (typeof sizeBytes !== 'number' || typeof mtimeMs !== 'number' || typeof isDirectory !== 'boolean') return null
  return { sizeBytes, mtimeMs: instant(mtimeMs), isDirectory }
}

const isPosix = (p: string): boolean => p.startsWith('/')

/**
 * Seconds the WSL reader may print nothing before Rust stops it. It prints at least every
 * 5 s while it works, so only a hung `wsl.exe` goes this long: on 2 Dec one hung 15 minutes.
 * The 5 s line comes from a timer, so a read stuck inside a live Node process is not caught
 * here; the person's Cancel still stops it, through the reader's stdin.
 */
export const WSL_IDLE_SECS = 60

/**
 * git for each `cwd`, run where that path makes sense: a POSIX `cwd` came from a WSL
 * source's logs and runs inside that distro; any other runs on Windows. When a source has
 * no host, the first WSL source folder names the distro. With no WSL source folder there is
 * nowhere to ask about a POSIX `cwd`, and a distro that is not running cannot be asked: both
 * answer `false`, never `null`.
 *
 * A source folder with a Mac path, and none in WSL, means the app runs on a Mac: git runs
 * there for every POSIX `cwd`, and a Windows path in its logs is `unsupported`, so it keeps
 * its own project.
 */
export class RoutedScanHost {
  #wsl: Promise<readonly WslSource[]> | null = null
  readonly #hosts = new Map<string, AppScanHost>()

  constructor(
    private readonly roots: () => readonly string[],
    private readonly invoke: Invoke = tauriInvoke,
  ) {}

  #hostFor(host: SourceHost): AppScanHost {
    const key = JSON.stringify(host)
    let found = this.#hosts.get(key)
    if (found === undefined) {
      found = new AppScanHost(host, this.invoke)
      this.#hosts.set(key, found)
    }
    return found
  }

  /** The host to ask about POSIX folders; false when no source is in WSL or its distro gave no answer. */
  async #wslHost(): Promise<SourceHost | false> {
    // With no distros given, only a WSL root has no host.
    const roots = this.roots().map((root) => absPath(root)).filter((root) => hostOfRoot(root, []) === null)
    if (roots.length === 0) return false
    this.#wsl ??= wslSources(this.invoke)
    const distros = await this.#wsl.catch((): readonly WslSource[] => [])
    for (const root of roots) {
      const host = hostOfRoot(root, distros)
      if (host?.kind === 'wsl') return host
    }
    // Not kept: the distro may be running by the next scan.
    this.#wsl = null
    return false
  }

  async gitCommonDirs(cwds: readonly AbsPath[]): Promise<readonly GitAnswer[]> {
    const ask = (host: SourceHost, cwd: AbsPath): Promise<GitAnswer> => this.#hostFor(host).gitCommonDir(cwd).catch(() => false as const)
    const kinds = new Set(this.roots().map((root) => hostOfRoot(absPath(root), [])?.kind ?? 'wsl'))
    if (kinds.has('local') && !kinds.has('wsl')) {
      return Promise.all(cwds.map((cwd) => (isLocalPath(cwd) ? ask({ kind: 'local' }, cwd) : Promise.resolve('unsupported' as const))))
    }
    const wsl = cwds.some(isPosix) ? await this.#wslHost() : false
    return Promise.all(
      cwds.map((cwd) => {
        if (!isPosix(cwd)) return ask({ kind: 'windows' }, cwd)
        return wsl === false ? Promise.resolve(wsl) : ask(wsl, cwd)
      }),
    )
  }

  async agySummaries(root: AbsPath): Promise<readonly AgySummaryRow[]> {
    const host = this.#hostFor({ kind: isLocalPath(root) ? 'local' : 'windows' })
    const rows = await host.agySummaries(root)
    // Rust calls the file missing whenever it cannot see it, so ask again in a way that tells the two apart.
    if (host.lastAgyRead?.database === 'missing' && statOf(await this.invoke('reader_stat', { path: joinPath(root, 'conversation_summaries.db') })) !== null) {
      throw new Error('the database is there but could not be read')
    }
    return rows
  }
}

/**
 * The roots a fresh profile starts with: the three default roots of each running
 * WSL distro that holds them, the default distro first. The app never starts a stopped one.
 */
export function defaultRootsOf(distros: readonly WslSource[]): readonly DefaultRoot[] {
  const ordered = [...distros].sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
  return ordered.flatMap((d) => {
    const home = d.home
    if (!d.running || home === null) return []
    return d.roots.filter((r) => r.exists).map((r) => ({ path: r.path, runner: r.runner, host: { kind: 'wsl' as const, distro: d.distro, home } }))
  })
}

export function tauriServices(invoke: RawInvoke = tauriInvoke): ReaderHostServices {
  let folders: readonly SourceFolder[] = []
  const host = new RoutedScanHost(() => folders.map((f) => f.path), invoke)
  const storageDisk: StorageDisk = {
    entry: async (path) => {
      const value = await invoke('storage_entry', { path })
      if (!isObject(value) || typeof value['sizeBytes'] !== 'number') return null
      const kind = value['kind']
      if (kind !== 'file' && kind !== 'directory' && kind !== 'link' && kind !== 'other') return null
      return { kind, sizeBytes: value['sizeBytes'] }
    },
    names: async (dir) => {
      const value = await invoke('storage_names', { dir })
      return Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string') : []
    },
    makeRoot: async () => { await invoke('storage_make_root') },
    makeDir: async (dir) => { await invoke('storage_make_dir', { dir }) },
    create: async (path, bytes) => { await invoke('storage_create', { path, bytes }) },
    append: async (path, bytes) => { await invoke('storage_append', { path, bytes }) },
    readRange: async (path, offset, length) => bytesOf(await invoke('storage_read_range', { path, offset, length })),
    rename: async (from, to) => { await invoke('storage_rename', { from, to }) },
    removeFile: async (path) => { await invoke('storage_remove_file', { path }) },
    removeEmptyDir: async (dir) => { await invoke('storage_remove_empty_dir', { dir }) },
  }
  return {
    stat: async (path) => statOf(await invoke('reader_stat', { path })),
    list: async (path): Promise<readonly ListedEntry[]> => {
      return asListing(await invoke('reader_list', { path }))
    },
    read: async (path, offset, length) => bytesOf(await invoke('reader_read', { path, offset, length })),
    readBatch: async (requests: readonly ReadRequest[]) => bytesOf(await invoke('reader_read_batch', { requests })),
    gitCommonDirs: (cwds) => host.gitCommonDirs(cwds),
    agySummaries: (root) => host.agySummaries(root),
    readSnapshot: async () => bytesOf(await invoke('reader_snapshot_read')),
    writeSnapshot: async (bytes) => {
      await invoke('reader_snapshot_write', bytes)
    },
    sources: async () => {
      folders = asFolders(await invoke('source_folders'))
      return folders
    },
    onSources: (handler) => {
      const stop = listen<unknown>('sources-changed', (event) => {
        folders = asFolders(event.payload)
        handler(folders)
      })
      return () => {
        void stop.then((unlisten) => {
          unlisten()
        })
      }
    },
    readSourcesConfig: async () => bytesOf(await invoke('sources_config_read')),
    writeSourcesConfig: async (bytes) => {
      await invoke('sources_config_write', bytes)
    },
    openFolder: async (path, runner) => {
      folders = asFolders(await invoke('add_source_folder', { path, runner }))
      return folders
    },
    closeFolder: async (path) => {
      folders = asFolders(await invoke('remove_source_folder', { path }))
      return folders
    },
    wsl: {
      scan: async (distro, job, onLine) => {
        // The lines stream as events; the command's own reply carries the last one, which
        // can arrive before the last event does.
        const stop = await listen<unknown>('wsl-reader-line', (event) => {
          const p = event.payload
          if (isObject(p) && p['distro'] === distro && typeof p['line'] === 'string') onLine(p['line'])
        })
        try {
          const run = await invoke('wsl_reader_scan', { distro, job, idleSecs: WSL_IDLE_SECS })
          if (!isObject(run)) throw new Error('the WSL reader gave no reply')
          return {
            code: typeof run['code'] === 'number' ? run['code'] : null,
            last: typeof run['last'] === 'string' ? run['last'] : null,
            stderr: typeof run['stderr'] === 'string' ? run['stderr'] : '',
            elapsedMs: typeof run['elapsedMs'] === 'number' ? run['elapsedMs'] : 0,
          }
        } finally {
          stop()
        }
      },
      stop: async (distro) => {
        await invoke('wsl_reader_stop', { distro })
      },
      readIndex: async (distro) => bytesOf(await invoke('wsl_index_read', { distro })),
    },
    sourceDefaults: async (): Promise<SourceDefaults> => {
      const [name, distros, local] = await Promise.all([
        invoke('machine_name'),
        wslSources(invoke),
        localRoots(invoke),
      ])
      if (name !== null && typeof name !== 'string') throw new Error('Invalid machine name reply')
      if (distros.some((distro) => distro.running && distro.home === null)) {
        throw new Error('Discovery could not read the home directory of a running WSL distro')
      }
      const here = local.filter((r) => r.exists).map((r) => ({ path: r.path, runner: r.runner, host: { kind: 'local' as const } }))
      return { machineName: name, roots: [...defaultRootsOf(distros), ...here] }
    },
    storageRoot: async () => {
      const root = await invoke('storage_root')
      if (typeof root !== 'string') throw new Error('App storage path was not returned')
      return absPath(root)
    },
    storageDisk,
  }
}
