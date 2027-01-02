// The worker's way out. Tauri puts its `invoke` bridge in the window, not in Web
// Workers, so the reader's worker asks the window for each file read, git answer and
// snapshot write, and the window asks Rust (`tauri-services.ts`). This channel is the
// app's own plumbing: the UI never sees it, and `Transport` stays the only seam.
//
// worker -> window: `{ bridge, request }` and `{ note }`
// window -> worker: `{ bridgeReply, ... }`, `{ bridgeSources }` and `{ bridgeWslLine }`

import { absPath, FileAccessError, instant, runId } from 'agent-logs'
import type { AbsPath, AgySummaryRow, DiskEntry, FileAccessReason, FileStat, GitLookup, RunId, ScanHost, StorageDisk } from 'agent-logs'

import type { GitAnswer, SourceHost } from './host'
import type { ReaderNote, SnapshotStore, WslReaderPort, WslRun } from './service'
import type { DefaultRoot, SourceDefaults } from './sources/config'
import { isObject } from './wire'
import { NO_WSL_READER } from './wsl-job'

/** `mixed`: a folder the user added that is no runner's default root. */
export type SourceRunner = 'claude_code' | 'codex' | 'agy' | 'mixed'

/** One folder Rust holds open to the reader (`source_folders`, `sources-changed`). */
export interface SourceFolder {
  readonly path: string
  readonly runner: SourceRunner
}

/** One entry of a folder listing, with what a rescan compares. */
export interface ListedEntry {
  readonly name: string
  readonly isDirectory: boolean
  readonly sizeBytes: number
  readonly mtimeMs: number
}

/** What the window does for the worker. */
export interface ReaderHostServices {
  stat(path: AbsPath): Promise<FileStat | null>
  list(path: AbsPath): Promise<readonly ListedEntry[]>
  read(path: AbsPath, offset: number, length: number): Promise<Uint8Array>
  readBatch?(requests: readonly ReadRequest[]): Promise<Uint8Array>
  /** One answer per `cwd`, in order. */
  gitCommonDirs(cwds: readonly AbsPath[]): Promise<readonly GitAnswer[]>
  /** Rejects when the rows are there but cannot be read. */
  agySummaries(root: AbsPath): Promise<readonly AgySummaryRow[]>
  readSnapshot(): Promise<Uint8Array>
  writeSnapshot(bytes: Uint8Array): Promise<void>
  sources(): Promise<readonly SourceFolder[]>
  onSources(handler: (folders: readonly SourceFolder[]) => void): () => void
  /** The saved sources config; empty when there is none yet. */
  readSourcesConfig(): Promise<Uint8Array>
  writeSourcesConfig(bytes: Uint8Array): Promise<void>
  /** Opens a folder to the reader (`add_source_folder`); rejects with Rust's refusal. Returns every open folder. */
  openFolder(path: AbsPath, runner: SourceRunner): Promise<readonly SourceFolder[]>
  /** Takes a folder off the list of sources Rust holds (`remove_source_folder`). */
  closeFolder(path: AbsPath): Promise<readonly SourceFolder[]>
  /** The machine's name and the default roots a fresh profile starts with. */
  sourceDefaults(): Promise<SourceDefaults>
  /** The reader inside WSL (`wsl_reader_scan`); absent where there is no WSL. */
  readonly wsl?: WslReaderPort
  /** App-owned storage, separate from the read-only source-folder capability. */
  readonly storageRoot?: () => Promise<AbsPath>
  readonly storageDisk?: StorageDisk
}

export type BridgeRequest =
  | { readonly op: 'stat'; readonly path: string }
  | { readonly op: 'list'; readonly path: string }
  | { readonly op: 'read'; readonly path: string; readonly offset: number; readonly length: number }
  | { readonly op: 'read-batch'; readonly requests: readonly ReadRequest[] }
  | { readonly op: 'git'; readonly cwds: readonly string[] }
  | { readonly op: 'agy'; readonly root: string }
  | { readonly op: 'snapshot-read' }
  | { readonly op: 'snapshot-write'; readonly bytes: Uint8Array }
  | { readonly op: 'sources' }
  | { readonly op: 'config-read' }
  | { readonly op: 'config-write'; readonly bytes: Uint8Array }
  | { readonly op: 'folder-open'; readonly path: string; readonly runner: SourceRunner }
  | { readonly op: 'folder-close'; readonly path: string }
  | { readonly op: 'defaults' }
  | { readonly op: 'wsl-scan'; readonly distro: string; readonly job: unknown }
  | { readonly op: 'wsl-stop'; readonly distro: string }
  | { readonly op: 'wsl-index'; readonly distro: string }
  | { readonly op: 'storage-root' }
  | { readonly op: 'storage-entry'; readonly path: string }
  | { readonly op: 'storage-names'; readonly path: string }
  | { readonly op: 'storage-make-root' }
  | { readonly op: 'storage-make-dir'; readonly path: string }
  | { readonly op: 'storage-create'; readonly path: string; readonly bytes: Uint8Array }
  | { readonly op: 'storage-append'; readonly path: string; readonly bytes: Uint8Array }
  | { readonly op: 'storage-read'; readonly path: string; readonly offset: number; readonly length: number }
  | { readonly op: 'storage-rename'; readonly from: string; readonly to: string }
  | { readonly op: 'storage-remove-file'; readonly path: string }
  | { readonly op: 'storage-remove-dir'; readonly path: string }

export interface BridgeError {
  readonly reason: FileAccessReason | null
  readonly path: string | null
  readonly message: string
}

export interface ReadRequest {
  readonly path: AbsPath
  readonly offset: number
  readonly length: number
}

export type BridgeReply =
  | { readonly bridgeReply: number; readonly ok: true; readonly value: unknown }
  | { readonly bridgeReply: number; readonly ok: false; readonly error: BridgeError }

/** A `message` event, as far as the bridge reads it. */
export interface PortEvent {
  readonly data: unknown
}

/** The part of a `Worker`, a worker's `self`, or a `MessagePort` the bridge uses. */
export interface Port {
  /** `transfer` hands each buffer over rather than copying it; `[]` for none. */
  postMessage(message: unknown, transfer: ArrayBuffer[]): void
  addEventListener(type: 'message', handler: (event: PortEvent) => void): void
  removeEventListener(type: 'message', handler: (event: PortEvent) => void): void
}

const RUNNERS: readonly SourceRunner[] = ['claude_code', 'codex', 'agy', 'mixed']
const REASONS: readonly FileAccessReason[] = ['not-found', 'permission-denied', 'not-a-file', 'not-a-directory', 'io']
const reasonIn = (v: unknown): FileAccessReason | null => REASONS.find((r) => r === v) ?? null

const messageOf = (thrown: unknown): string => {
  if (thrown instanceof Error) return thrown.message
  if (typeof thrown === 'string') return thrown
  if (isObject(thrown) && typeof thrown['message'] === 'string') return thrown['message']
  return JSON.stringify(thrown)
}

/** A thrown value as it crosses to the worker. Rust's read errors carry a `reason`. */
export function bridgeErrorOf(thrown: unknown, path: string | null): BridgeError {
  if (thrown instanceof FileAccessError) return { reason: thrown.reason, path: thrown.path, message: thrown.message }
  const reason = isObject(thrown) ? reasonIn(thrown['reason']) : null
  return { reason, path, message: messageOf(thrown) }
}

/* ---------------------------------------------- checks at either end -- */

const NOTE_KINDS: readonly ReaderNote['kind'][] = ['snapshot-loaded', 'snapshot-saved', 'snapshot-failed', 'scan-settled', 'sources-loaded', 'wsl-scanned', 'records-held']
const WSL_OUTCOMES: readonly Extract<ReaderNote, { kind: 'wsl-scanned' }>['outcome'][] = ['done', 'cancelled', 'busy', 'unreachable', 'no-node']
const CONFIG_STATES: readonly Extract<ReaderNote, { kind: 'sources-loaded' }>['state'][] = ['none', 'loaded', 'unreadable']

/** A note from the worker. The worker is this app's own code, so the kind is the check. */
function asNote(v: unknown): ReaderNote | null {
  if (!isObject(v)) return null
  const kind = NOTE_KINDS.find((k) => k === v['kind'])
  if (kind === undefined) return null
  const num = (key: string): number => {
    const n = v[key]
    return typeof n === 'number' ? n : 0
  }
  switch (kind) {
    case 'snapshot-loaded': {
      const state = v['state'] === 'loaded' || v['state'] === 'unreadable' ? v['state'] : 'none'
      return { kind, state, bytes: num('bytes'), readMs: num('readMs'), parseMs: num('parseMs'), runs: num('runs'), repriced: num('repriced') }
    }
    case 'snapshot-saved':
      return { kind, bytes: num('bytes'), ms: num('ms'), runs: num('runs') }
    case 'snapshot-failed':
      return { kind, why: typeof v['why'] === 'string' ? v['why'] : '' }
    case 'sources-loaded': {
      const state = CONFIG_STATES.find((k) => k === v['state']) ?? 'unreadable'
      return { kind, state, sources: num('sources'), added: num('added'), adopted: num('adopted'), unopened: num('unopened'), pruned: num('pruned') }
    }
    case 'scan-settled': {
      const outcome = v['outcome'] === 'cancelled' || v['outcome'] === 'failed' ? v['outcome'] : 'done'
      const stopMs = v['stopMs']
      return {
        kind,
        scanId: typeof v['scanId'] === 'string' ? v['scanId'] : '',
        outcome,
        runs: num('runs'),
        files: num('files'),
        stopMs: typeof stopMs === 'number' ? stopMs : null,
        changedRuns: num('changedRuns'),
        removedRuns: num('removedRuns'),
        io: numbersIn(v['io']),
      }
    }
    case 'wsl-scanned':
      return {
        kind,
        distro: typeof v['distro'] === 'string' ? v['distro'] : '',
        outcome: WSL_OUTCOMES.find((o) => o === v['outcome']) ?? 'unreachable',
        ms: num('ms'),
        scanMs: num('scanMs'),
        loadMs: num('loadMs'),
        saveMs: num('saveMs'),
        runs: num('runs'),
        filesRead: num('filesRead'),
        bytesRead: num('bytesRead'),
        changedRuns: num('changedRuns'),
        removedRuns: num('removedRuns'),
        why: typeof v['why'] === 'string' ? v['why'] : '',
      }
    case 'records-held': {
      const asRun = (x: unknown): RunId[] => {
        if (typeof x !== 'string') return []
        try {
          return [runId(x)]
        } catch {
          return []
        }
      }
      const ids = (x: unknown): RunId[] => (Array.isArray(x) ? x.flatMap(asRun) : [])
      const [opened] = asRun(v['opened'])
      if (opened === undefined) return null
      return { kind, opened, runIds: ids(v['runIds']), bytes: num('bytes'), dropped: ids(v['dropped']) }
    }
  }
}

function numbersIn(v: unknown): Readonly<Record<string, number>> {
  const out: Record<string, number> = {}
  if (isObject(v)) for (const [key, value] of Object.entries(v)) if (typeof value === 'number') out[key] = value
  return out
}

const isString = (v: unknown): v is string => typeof v === 'string'
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

function asRequest(v: unknown): BridgeRequest | null {
  if (!isObject(v)) return null
  const { path, root, offset, length, cwds, bytes } = v
  switch (v['op']) {
    case 'stat':
    case 'list':
      return isString(path) ? { op: v['op'], path } : null
    case 'read':
      return isString(path) && isCount(offset) && isCount(length) ? { op: 'read', path, offset, length } : null
    case 'read-batch': {
      const raw: unknown = v['requests']
      if (!Array.isArray(raw) || raw.length > 32) return null
      const requests: ReadRequest[] = []
      for (const row of raw) {
        if (!isObject(row) || !isString(row['path']) || !isCount(row['offset']) || !isCount(row['length'])) return null
        requests.push({ path: absPath(row['path']), offset: row['offset'], length: row['length'] })
      }
      return { op: 'read-batch', requests }
    }
    case 'git':
      return Array.isArray(cwds) && cwds.every(isString) ? { op: 'git', cwds } : null
    case 'agy':
      return isString(root) ? { op: 'agy', root } : null
    case 'snapshot-read':
      return { op: 'snapshot-read' }
    case 'snapshot-write':
      return bytes instanceof Uint8Array ? { op: 'snapshot-write', bytes } : null
    case 'sources':
      return { op: 'sources' }
    case 'config-read':
      return { op: 'config-read' }
    case 'config-write':
      return bytes instanceof Uint8Array ? { op: 'config-write', bytes } : null
    case 'folder-open': {
      const runner = RUNNERS.find((r) => r === v['runner'])
      return isString(path) && runner !== undefined ? { op: 'folder-open', path, runner } : null
    }
    case 'folder-close':
      return isString(path) ? { op: 'folder-close', path } : null
    case 'defaults':
      return { op: 'defaults' }
    case 'wsl-scan':
      return isString(v['distro']) && isObject(v['job']) ? { op: 'wsl-scan', distro: v['distro'], job: v['job'] } : null
    case 'wsl-stop':
    case 'wsl-index':
      return isString(v['distro']) ? { op: v['op'], distro: v['distro'] } : null
    case 'storage-root':
    case 'storage-make-root':
      return { op: v['op'] }
    case 'storage-entry':
    case 'storage-names':
    case 'storage-make-dir':
    case 'storage-remove-file':
    case 'storage-remove-dir':
      return isString(path) ? { op: v['op'], path } : null
    case 'storage-create':
    case 'storage-append':
      return isString(path) && bytes instanceof Uint8Array ? { op: v['op'], path, bytes } : null
    case 'storage-read':
      return isString(path) && isCount(offset) && isCount(length) ? { op: 'storage-read', path, offset, length } : null
    case 'storage-rename':
      return isString(v['from']) && isString(v['to']) ? { op: 'storage-rename', from: v['from'], to: v['to'] } : null
    default:
      return null
  }
}

function asBridgeError(v: unknown): BridgeError {
  if (!isObject(v)) return { reason: null, path: null, message: 'The window gave no reason' }
  return {
    reason: reasonIn(v['reason']),
    path: isString(v['path']) ? v['path'] : null,
    message: isString(v['message']) ? v['message'] : 'The window gave no reason',
  }
}

function isAgyRow(v: unknown): v is AgySummaryRow {
  return (
    isObject(v) &&
    isString(v['conversationId']) &&
    Array.isArray(v['workspaceUris']) &&
    v['workspaceUris'].every(isString) &&
    isString(v['parentConversationId']) &&
    typeof v['nestingDepth'] === 'number' &&
    isString(v['agentName'])
  )
}

/* ------------------------------------------------------ the window side -- */

/** `bytes` over a buffer of its own, so handing the buffer over moves nothing else. */
export function owned(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return new Uint8Array(bytes.buffer)
  }
  return new Uint8Array(bytes)
}

function pathOf(request: BridgeRequest): string | null {
  return 'path' in request ? request.path : 'root' in request ? request.root : null
}

/** The job the worker sent, checked as far as the window passes it on. */
function wslJobOf(v: unknown): Parameters<WslReaderPort['scan']>[1] {
  if (!isObject(v) || (v['mode'] !== 'incremental' && v['mode'] !== 'full') || !Array.isArray(v['sources'])) {
    throw new Error('not a WSL reader job')
  }
  const sources: readonly unknown[] = v['sources']
  const rawKeep = v['keep'] ?? []
  if (!Array.isArray(rawKeep)) throw new Error('not a WSL reader job')
  const keepItems: readonly unknown[] = rawKeep
  const keep = keepItems.filter(isString)
  if (keep.length !== keepItems.length) throw new Error('not a WSL reader job')
  const jobOf = jobOfWire(v['mode'], sources, keep)
  if (jobOf === null) throw new Error('not a WSL reader job')
  return jobOf
}

function jobOfWire(mode: 'incremental' | 'full', sources: readonly unknown[], keep: readonly string[]): Parameters<WslReaderPort['scan']>[1] | null {
  const out: Parameters<WslReaderPort['scan']>[1]['sources'][number][] = []
  for (const s of sources) {
    if (!isObject(s)) return null
    const { id, label, rootPath } = s
    const runner = RUNNERS.find((r) => r === s['runner'])
    if (!isString(id) || !isString(label) || !isString(rootPath) || runner === undefined) return null
    out.push({ id, label, runner, rootPath })
  }
  return { mode, sources: out, keep }
}

async function perform(
  services: ReaderHostServices,
  request: BridgeRequest,
  port: Port,
): Promise<{ value: unknown; transfer: ArrayBuffer[] }> {
  switch (request.op) {
    case 'stat':
      return { value: await services.stat(absPath(request.path)), transfer: [] }
    case 'list':
      return { value: await services.list(absPath(request.path)), transfer: [] }
    case 'read': {
      const bytes = owned(await services.read(absPath(request.path), request.offset, request.length))
      return { value: bytes, transfer: [bytes.buffer] }
    }
    case 'read-batch': {
      const bytes = owned(services.readBatch === undefined
        ? encodeReadBatch(await Promise.all(request.requests.map((r) =>
            services.read(absPath(r.path), r.offset, r.length).catch((thrown: unknown) => bridgeErrorOf(thrown, r.path)))))
        : await services.readBatch(request.requests))
      return { value: bytes, transfer: [bytes.buffer] }
    }
    case 'git':
      return { value: await services.gitCommonDirs(request.cwds.map((c) => absPath(c))), transfer: [] }
    case 'agy':
      return { value: await services.agySummaries(absPath(request.root)), transfer: [] }
    case 'snapshot-read': {
      const bytes = owned(await services.readSnapshot())
      return { value: bytes, transfer: [bytes.buffer] }
    }
    case 'snapshot-write':
      await services.writeSnapshot(request.bytes)
      return { value: null, transfer: [] }
    case 'sources':
      return { value: await services.sources(), transfer: [] }
    case 'config-read': {
      const bytes = owned(await services.readSourcesConfig())
      return { value: bytes, transfer: [bytes.buffer] }
    }
    case 'config-write':
      await services.writeSourcesConfig(request.bytes)
      return { value: null, transfer: [] }
    case 'folder-open':
      return { value: await services.openFolder(absPath(request.path), request.runner), transfer: [] }
    case 'folder-close':
      return { value: await services.closeFolder(absPath(request.path)), transfer: [] }
    case 'defaults':
      return { value: await services.sourceDefaults(), transfer: [] }
    case 'wsl-scan': {
      if (services.wsl === undefined) throw new Error(NO_WSL_READER)
      const { distro } = request
      const run = await services.wsl.scan(distro, wslJobOf(request.job), (line) => {
        port.postMessage({ bridgeWslLine: { distro, line } }, [])
      })
      return { value: run, transfer: [] }
    }
    case 'wsl-stop':
      await services.wsl?.stop(request.distro)
      return { value: null, transfer: [] }
    case 'wsl-index': {
      if (services.wsl === undefined) throw new Error(NO_WSL_READER)
      const bytes = owned(await services.wsl.readIndex(request.distro))
      return { value: bytes, transfer: [bytes.buffer] }
    }
    case 'storage-root': {
      if (services.storageRoot === undefined) throw new Error('App storage is unavailable')
      return { value: await services.storageRoot(), transfer: [] }
    }
    case 'storage-entry': {
      if (services.storageDisk === undefined) throw new Error('App storage is unavailable')
      return { value: await services.storageDisk.entry(absPath(request.path)), transfer: [] }
    }
    case 'storage-names': {
      if (services.storageDisk === undefined) throw new Error('App storage is unavailable')
      return { value: await services.storageDisk.names(absPath(request.path)), transfer: [] }
    }
    case 'storage-make-root': {
      if (services.storageDisk === undefined || services.storageRoot === undefined) throw new Error('App storage is unavailable')
      await services.storageDisk.makeRoot(await services.storageRoot())
      return { value: null, transfer: [] }
    }
    case 'storage-make-dir': {
      if (services.storageDisk === undefined) throw new Error('App storage is unavailable')
      await services.storageDisk.makeDir(absPath(request.path))
      return { value: null, transfer: [] }
    }
    case 'storage-create': {
      if (services.storageDisk === undefined) throw new Error('App storage is unavailable')
      await services.storageDisk.create(absPath(request.path), request.bytes)
      return { value: null, transfer: [] }
    }
    case 'storage-append': {
      if (services.storageDisk === undefined) throw new Error('App storage is unavailable')
      await services.storageDisk.append(absPath(request.path), request.bytes)
      return { value: null, transfer: [] }
    }
    case 'storage-read': {
      if (services.storageDisk === undefined) throw new Error('App storage is unavailable')
      const bytes = owned(await services.storageDisk.readRange(absPath(request.path), request.offset, request.length))
      return { value: bytes, transfer: [bytes.buffer] }
    }
    case 'storage-rename': {
      if (services.storageDisk === undefined) throw new Error('App storage is unavailable')
      await services.storageDisk.rename(absPath(request.from), absPath(request.to))
      return { value: null, transfer: [] }
    }
    case 'storage-remove-file': {
      if (services.storageDisk === undefined) throw new Error('App storage is unavailable')
      await services.storageDisk.removeFile(absPath(request.path))
      return { value: null, transfer: [] }
    }
    case 'storage-remove-dir': {
      if (services.storageDisk === undefined) throw new Error('App storage is unavailable')
      await services.storageDisk.removeEmptyDir(absPath(request.path))
      return { value: null, transfer: [] }
    }
  }
}

/**
 * Answers the worker's requests with `services`, passes source changes on, and hands
 * each `note` to `onNote`. Returns a function that stops it.
 */
export function serveBridge(port: Port, services: ReaderHostServices, onNote: (note: ReaderNote) => void = () => undefined): () => void {
  const handler = (event: PortEvent): void => {
    const data: unknown = event.data
    if (!isObject(data)) return
    const note = asNote(data['note'])
    if (note !== null) {
      onNote(note)
      return
    }
    const id = data['bridge']
    const request = asRequest(data['request'])
    if (typeof id !== 'number' || request === null) return
    perform(services, request, port).then(
      ({ value, transfer }) => {
        port.postMessage({ bridgeReply: id, ok: true, value }, transfer)
      },
      (thrown: unknown) => {
        port.postMessage({ bridgeReply: id, ok: false, error: bridgeErrorOf(thrown, pathOf(request)) }, [])
      },
    )
  }
  port.addEventListener('message', handler)
  const stopSources = services.onSources((folders) => {
    port.postMessage({ bridgeSources: folders }, [])
  })
  return () => {
    port.removeEventListener('message', handler)
    stopSources()
  }
}

/* ------------------------------------------------------ the worker side -- */

/** A bridge error as the package's error, so `ScanIndex` reads it as it would a local one. */
function thrownOf(error: BridgeError): Error {
  if (error.reason !== null && error.path !== null) {
    return FileAccessError.of(error.reason, absPath(error.path), error.reason === 'io' ? error.message : undefined)
  }
  return new Error(error.message)
}

const asBytes = (v: unknown): Uint8Array => (v instanceof Uint8Array ? v : new Uint8Array(0))

function asFileStat(v: unknown): FileStat | null {
  if (!isObject(v)) return null
  const { sizeBytes, mtimeMs, isDirectory } = v
  if (typeof sizeBytes !== 'number' || typeof mtimeMs !== 'number' || typeof isDirectory !== 'boolean') return null
  return { sizeBytes, mtimeMs: instant(Math.round(mtimeMs)), isDirectory }
}

export function asListing(v: unknown): readonly ListedEntry[] {
  if (!Array.isArray(v)) return []
  return v.flatMap((e: unknown) => {
    if (!isObject(e)) return []
    const { name, isDirectory, sizeBytes, mtimeMs } = e
    if (typeof name !== 'string' || typeof isDirectory !== 'boolean') return []
    if (typeof sizeBytes !== 'number' || typeof mtimeMs !== 'number') return []
    return [{ name, isDirectory, sizeBytes, mtimeMs }]
  })
}



function asHost(v: unknown): SourceHost | null {
  if (!isObject(v)) return null
  if (v['kind'] === 'windows' || v['kind'] === 'local') return { kind: v['kind'] }
  const { distro, home } = v
  return v['kind'] === 'wsl' && isString(distro) && isString(home) ? { kind: 'wsl', distro, home } : null
}

export function asDefaults(v: unknown): SourceDefaults {
  if (!isObject(v)) return { machineName: null, roots: [] }
  const machineName = isString(v['machineName']) && v['machineName'].trim().length > 0 ? v['machineName'] : null
  const raw: unknown = v['roots']
  const roots: DefaultRoot[] = []
  if (Array.isArray(raw)) {
    const items: readonly unknown[] = raw
    for (const r of items) {
      if (!isObject(r) || !isString(r['path'])) continue
      const runner = RUNNERS.find((k) => k === r['runner'])
      if (runner !== undefined) roots.push({ path: r['path'], runner, host: asHost(r['host']) })
    }
  }
  return { machineName, roots }
}

export function asFolders(v: unknown): readonly SourceFolder[] {
  if (!Array.isArray(v)) return []
  return v.flatMap((f: unknown) => {
    if (!isObject(f) || typeof f['path'] !== 'string') return []
    const runner = RUNNERS.find((r) => r === f['runner'])
    return runner === undefined ? [] : [{ path: f['path'], runner }]
  })
}

export interface BatchedReadOptions {
  /** A read that has not left the worker when this aborts is never sent. */
  readonly signal?: AbortSignal | undefined
  /** Hears of it when the batch this read went in failed whole. Called once a batch. */
  readonly onFailedBatch?: () => void
}

/** What the worker asks of the window. */
export interface WorkerBridge {
  stat(path: AbsPath): Promise<FileStat | null>
  list(path: AbsPath): Promise<readonly ListedEntry[]>
  read(path: AbsPath, offset: number, length: number, options?: BatchedReadOptions): Promise<Uint8Array>
  readonly host: ScanHost
  readonly store: SnapshotStore
  sources(): Promise<readonly SourceFolder[]>
  onSources(handler: (folders: readonly SourceFolder[]) => void): void
  note(note: ReaderNote): void
  readonly config: SnapshotStore
  openFolder(path: AbsPath, runner: SourceRunner): Promise<readonly SourceFolder[]>
  closeFolder(path: AbsPath): Promise<readonly SourceFolder[]>
  defaults(): Promise<SourceDefaults>
  readonly wsl: WslReaderPort
  readonly storageRoot: () => Promise<AbsPath>
  readonly storageDisk: StorageDisk
}

/** How a read in a batch went: the first byte of its row. `reader.rs` writes the same. */
const ROW_READ = 0
const ROW_FAILED = 1

/*
 * A batch's reply is one row for each read, in order: a byte that says how it went, four bytes
 * of length, low byte first, then the bytes read or, for a failed read, its error as JSON.
 */
export function encodeReadBatch(rows: readonly (Uint8Array | BridgeError)[]): Uint8Array {
  const bodies = rows.map((row) => (row instanceof Uint8Array ? row : new TextEncoder().encode(JSON.stringify(row))))
  const out = new Uint8Array(bodies.reduce((n, body) => n + 5 + body.length, 0))
  const view = new DataView(out.buffer)
  let at = 0
  bodies.forEach((body, i) => {
    out[at] = rows[i] instanceof Uint8Array ? ROW_READ : ROW_FAILED
    view.setUint32(at + 1, body.length, true)
    out.set(body, at + 5)
    at += 5 + body.length
  })
  return out
}

export function decodeReadBatch(bytes: Uint8Array, requests: readonly ReadRequest[]): (Uint8Array | BridgeError)[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  const rows: (Uint8Array | BridgeError)[] = []
  let at = 0
  for (const request of requests) {
    if (at + 5 > bytes.length) throw new Error('Incomplete batched read response')
    const kind = bytes[at]
    const size = view.getUint32(at + 1, true)
    at += 5
    if ((kind !== ROW_READ && kind !== ROW_FAILED) || at + size > bytes.length || (kind === ROW_READ && size > request.length)) {
      throw new Error('Invalid batched read response')
    }
    const body = bytes.slice(at, at + size)
    rows.push(kind === ROW_READ ? body : bridgeErrorOf(JSON.parse(new TextDecoder().decode(body)), request.path))
    at += size
  }
  if (at !== bytes.length) throw new Error('Trailing bytes in batched read response')
  return rows
}

function asWslRun(v: unknown): WslRun {
  if (!isObject(v)) return { code: null, last: null, stderr: '', elapsedMs: 0 }
  const { code, last, stderr, elapsedMs } = v
  return {
    code: typeof code === 'number' ? code : null,
    last: typeof last === 'string' ? last : null,
    stderr: typeof stderr === 'string' ? stderr : '',
    elapsedMs: typeof elapsedMs === 'number' ? elapsedMs : 0,
  }
}

/** The worker's half of the bridge, over its own `self`. */
export function workerBridge(port: Port): WorkerBridge {
  let nextId = 1
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  const sourceHandlers: ((folders: readonly SourceFolder[]) => void)[] = []
  const wslHandlers = new Map<string, (line: string) => void>()
  interface PendingRead {
    readonly request: ReadRequest
    readonly resolve: (bytes: Uint8Array) => void
    readonly reject: (error: Error) => void
    readonly options: BatchedReadOptions | undefined
  }
  const readQueue: PendingRead[] = []
  let readTimer: ReturnType<typeof setTimeout> | null = null

  port.addEventListener('message', (event) => {
    const data: unknown = event.data
    if (!isObject(data)) return
    const wslLine = data['bridgeWslLine']
    if (isObject(wslLine)) {
      const { distro, line } = wslLine
      if (isString(distro) && isString(line)) wslHandlers.get(distro)?.(line)
      return
    }
    if ('bridgeSources' in data) {
      const folders = asFolders(data['bridgeSources'])
      for (const h of sourceHandlers) h(folders)
      return
    }
    const id = data['bridgeReply']
    if (typeof id !== 'number') return
    const waiting = pending.get(id)
    if (waiting === undefined) return
    pending.delete(id)
    if (data['ok'] === true) waiting.resolve(data['value'])
    else waiting.reject(thrownOf(asBridgeError(data['error'])))
  })

  const ask = (request: BridgeRequest, transfer: ArrayBuffer[] = []): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId
      nextId += 1
      pending.set(id, { resolve, reject })
      port.postMessage({ bridge: id, request }, transfer)
    })

  const flushReads = (): void => {
    readTimer = null
    const batch: PendingRead[] = []
    for (let row = readQueue.shift(); row !== undefined; row = batch.length < 32 ? readQueue.shift() : undefined) {
      if (row.options?.signal?.aborted === true) row.reject(new Error('The read was cancelled'))
      else batch.push(row)
    }
    if (batch.length === 0) return
    const requests = batch.map((row) => row.request)
    ask({ op: 'read-batch', requests }).then((value) => {
      const rows = decodeReadBatch(asBytes(value), requests)
      rows.forEach((row, i) => {
        if (row instanceof Uint8Array) batch[i]?.resolve(row)
        else batch[i]?.reject(thrownOf(row))
      })
    }).catch(async () => {
      // A file that cannot be read fails in its own row. This is the batch itself failing: say so, then ask one at a time.
      batch[0]?.options?.onFailedBatch?.()
      await Promise.all(batch.map(async (row) => {
        try {
          row.resolve(asBytes(await ask({ op: 'read', ...row.request })))
        } catch (thrown) {
          row.reject(thrown instanceof Error ? thrown : new Error(String(thrown)))
        }
      }))
    })
    if (readQueue.length > 0) readTimer = setTimeout(flushReads, 0)
  }

  const storageBytes = async (op: 'storage-create' | 'storage-append', path: AbsPath, input: Uint8Array): Promise<void> => {
    const bytes = new Uint8Array(input)
    await ask({ op, path, bytes }, [bytes.buffer])
  }
  const storageEntry = async (path: AbsPath): Promise<DiskEntry | null> => {
    const value = await ask({ op: 'storage-entry', path })
    if (value === null) return null
    if (!isObject(value) || typeof value['sizeBytes'] !== 'number') return null
    const kind = value['kind']
    if (kind !== 'file' && kind !== 'directory' && kind !== 'link' && kind !== 'other') return null
    return { kind, sizeBytes: value['sizeBytes'] }
  }
  const storageNames = async (dir: AbsPath): Promise<readonly string[]> => {
    const value = await ask({ op: 'storage-names', path: dir })
    return Array.isArray(value) ? value.filter(isString) : []
  }

  // git calls made in one turn go to the window as one batch, so Rust starts `wsl.exe` once.
  let gitBatch: { cwd: AbsPath; resolve: (d: GitLookup) => void; reject: (e: Error) => void }[] = []
  const flushGit = (): void => {
    const batch = gitBatch
    gitBatch = []
    const cwds = [...new Set(batch.map((b) => b.cwd))]
    ask({ op: 'git', cwds }).then(
      (value) => {
        const dirs: readonly unknown[] = Array.isArray(value) ? value : []
        for (const b of batch) {
          const dir = dirs[cwds.indexOf(b.cwd)]
          if (dir === 'unsupported' || dir === null) b.resolve(dir)
          else if (typeof dir === 'string') b.resolve(absPath(dir))
          else b.reject(new Error(`git could not be asked about ${b.cwd}`))
        }
      },
      (thrown: unknown) => {
        for (const b of batch) b.reject(thrown instanceof Error ? thrown : new Error(String(thrown)))
      },
    )
  }

  return {
    stat: async (path) => asFileStat(await ask({ op: 'stat', path })),
    list: async (path) => asListing(await ask({ op: 'list', path })),
    read: (path, offset, length, options) => new Promise((resolve, reject) => {
      readQueue.push({ request: { path, offset, length }, resolve, reject, options })
      if (readQueue.length >= 32) {
        if (readTimer !== null) clearTimeout(readTimer)
        flushReads()
      } else readTimer ??= setTimeout(flushReads, 0)
    }),
    host: {
      gitCommonDir: (cwd) =>
        new Promise((resolve, reject) => {
          if (gitBatch.length === 0) setTimeout(flushGit, 0)
          gitBatch.push({ cwd, resolve, reject })
        }),
      agySummaries: async (root) => {
        const rows = await ask({ op: 'agy', root })
        if (!Array.isArray(rows)) throw new Error('agy: the reply is not a list of rows')
        return rows.filter(isAgyRow)
      },
    },
    store: {
      read: async () => asBytes(await ask({ op: 'snapshot-read' })),
      write: async (written) => {
        const bytes = owned(written)
        await ask({ op: 'snapshot-write', bytes }, [bytes.buffer])
      },
    },
    sources: async () => asFolders(await ask({ op: 'sources' })),
    onSources: (handler) => {
      sourceHandlers.push(handler)
    },
    note: (note) => {
      port.postMessage({ note }, [])
    },
    config: {
      read: async () => asBytes(await ask({ op: 'config-read' })),
      write: async (written) => {
        const bytes = owned(written)
        await ask({ op: 'config-write', bytes }, [bytes.buffer])
      },
    },
    openFolder: async (path, runner) => asFolders(await ask({ op: 'folder-open', path, runner })),
    closeFolder: async (path) => asFolders(await ask({ op: 'folder-close', path })),
    defaults: async () => asDefaults(await ask({ op: 'defaults' })),
    wsl: {
      scan: async (distro, job, onLine) => {
        wslHandlers.set(distro, onLine)
        try {
          return asWslRun(await ask({ op: 'wsl-scan', distro, job }))
        } finally {
          wslHandlers.delete(distro)
        }
      },
      stop: async (distro) => {
        await ask({ op: 'wsl-stop', distro })
      },
      readIndex: async (distro) => asBytes(await ask({ op: 'wsl-index', distro })),
    },
    storageRoot: async () => {
      const value = await ask({ op: 'storage-root' })
      if (!isString(value)) throw new Error('App storage path was not returned')
      return absPath(value)
    },
    storageDisk: {
      entry: storageEntry,
      names: storageNames,
      makeRoot: async () => { await ask({ op: 'storage-make-root' }) },
      makeDir: async (dir) => { await ask({ op: 'storage-make-dir', path: dir }) },
      create: (path, bytes) => storageBytes('storage-create', path, bytes),
      append: (path, bytes) => storageBytes('storage-append', path, bytes),
      readRange: async (path, offset, length) => asBytes(await ask({ op: 'storage-read', path, offset, length })),
      rename: async (from, to) => { await ask({ op: 'storage-rename', from, to }) },
      removeFile: async (path) => { await ask({ op: 'storage-remove-file', path }) },
      removeEmptyDir: async (dir) => { await ask({ op: 'storage-remove-dir', path: dir }) },
    },
  }
}
