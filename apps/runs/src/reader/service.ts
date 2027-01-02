// The reader: `ScanIndex` behind the calls `rescanSources`, `cancelScan`,
// `getScanStatus` and an interim `getSourcesView`, with the scan events. It knows nothing about
// workers or Tauri: its ports give it files, the host, the snapshot store, a clock and
// a place to send events, so the same code runs in the app's worker and in a test.
//
// The index loads from the snapshot before any call is answered. It is saved after a
// scan that changed it, including one that was cancelled, since "the index keeps
// whatever it finished" (`cancelScan`). The Index also saves newly assigned centers
// before it publishes them, so closing the window mid-scan keeps their positions.
//
// The sources: the saved config (`sources/config.ts`), the three default roots (in WSL, or in
// a Mac's home folder) on a fresh profile, and `getSourcesView`, `addSource`, `relabelSource` and
// `removeSource`. The index holds the runs of saved sources only: a launch drops the rest.
//
// The WSL reader: a source whose logs sit inside WSL is read
// by a Node process inside WSL (`wsl-reader/`), not over `\\wsl.localhost`. A scan asks
// the `wsl` port to run it, then takes its index in whole (`ScanIndex.adoptSources`). When
// WSL does not answer, the source keeps the runs it had and shows an error; when the
// distro has no Node, the reader falls back to reading the share itself. A launch with a
// saved source list waits on nothing in WSL, so the index shows from the snapshot at once.

import { absPath, copyPlanOf, duration, FileAccessError, instant, readStepDetail, ScanIndex, scanIndexSnapshotOf, StorageError, StorageGuardError, withStoredCopies } from 'agent-logs'
import type { AbsPath, CopyStore, FileAccess, Project, RunId, RunRecord, ScanHost, ScanIndexSnapshot, ScanProgress, ScanUpdate, Source, SourceId, Step, StepId, StepSource, StorageHome, StoragePolicy, StoredCopies } from 'agent-logs'
import { canonicalOf, shareSummaryOf } from 'run-share'

import type {
  ApiError,
  CallName,
  IndexView,
  ReaderCalls,
  RecordRow,
  ReaderEvent,
  ReplyMessage,
  ReplyMeta,
  ScanId,
  ScanStatus,
  ScanTicket,
  StoragePolicyPreview,
  StoragePolicyRequest,
} from './api'
import type { SourceFolder, SourceRunner } from './bridge'
import type { SourceHost } from './host'
import type { ConfigRead, SourceDefaults, SourceEntry, SourceHealth, SourcesConfig } from './sources'
import {
  checkAddSource,
  checkRelabelSource,
  checkRemoveSource,
  conflictOf,
  defaultLabelOf,
  isLocalPath,
  EMPTY_CONFIG,
  DEFAULT_STORAGE_POLICY,
  encodeSourcesConfig,
  HEALTHY,
  mapEntries,
  normalizedRoot,
  readSourcesConfig,
  refusalOf,
  runnerOfRoot,
  sourceIdOf,
  sourceOf,
  sourcesViewOf,
  withoutSource,
  withSource,
} from './sources'
import { checkCompareViewRequest, compareViewOf } from './compare-view'
import { checkDeliveryListRequest, deliveryListOf } from './delivery-list'
import { DeliveryNear } from './delivery-near'
import { checkDeliveryViewRequest, deliveryViewOf } from './delivery-view'
import { checkIndexViewRequest, indexRowOf, indexViewKey, indexViewOf } from './index-view'
import type { IndexInputs } from './index-view'
import { checkProjectTrendsRequest, projectTrendsOf } from './project-trends'
import { checkProjectViewRequest, projectViewOf } from './project-view'
import { checkRecordStepsRequest, checkStepDetailRequest, filterKeyOf, hashOf, pageOf, readCursor, rowsIn, stepDetailOf } from './record-steps'
import type { RowFilter } from './record-steps'
import { checkRecordViewRequest, recordViewOf, rowsOf } from './record-view'
import { watchIndexChanges } from './index-change-pacer'
import { checkSearchRequest, SearchIndex } from './search'
import { checkCancelScan, checkNoParams, checkRescan, scanId } from './wire'
import type { WslJobSource } from './wsl-job'
import { lineOf, NO_WSL_READER } from './wsl-job'
import { checkStoragePolicy, checkStoragePolicyPreview } from './sources/requests'

/** CopyStore operations the service needs; the adapter owns its app-data storage root. */
export type ReaderCopies = StoredCopies & Pick<CopyStore, 'copy' | 'copies' | 'matching' | 'remove' | 'storedCopyBytes'>

/** The snapshot file, as bytes. An empty array means there is none yet. */
export interface SnapshotStore {
  read(): Promise<Uint8Array>
  write(bytes: Uint8Array): Promise<void>
}

/** What the reader asks of the window about sources. */
export interface SourcesPort {
  /** The saved config's bytes; empty when there is none yet. */
  readonly config: SnapshotStore
  /** The folders Rust holds open to the reader. */
  opened(): Promise<readonly SourceFolder[]>
  /** Hears the list whenever Rust's changes. */
  onOpened(handler: (folders: readonly SourceFolder[]) => void): void
  /** Opens a folder to the reader; rejects with Rust's refusal. Returns every open folder. */
  openFolder(path: AbsPath, runner: SourceRunner): Promise<readonly SourceFolder[]>
  closeFolder(path: AbsPath): Promise<readonly SourceFolder[]>
  defaults(): Promise<SourceDefaults>
}

/** How one run of the WSL reader ended, as Rust saw it (`wsl_reader_scan`). */
export interface WslRun {
  readonly code: number | null
  /** The last line it printed: the reader's `done`, `cancelled`, `failed` or `busy`. */
  readonly last: string | null
  readonly stderr: string
  readonly elapsedMs: number
}

/** The reader inside WSL, run through Rust. */
export interface WslReaderPort {
  /** Runs one scan; `onLine` hears each line as it prints. Rejects when `wsl.exe` did not answer. */
  scan(distro: string, job: { readonly mode: 'incremental' | 'full'; readonly sources: readonly WslJobSource[]; readonly keep: readonly string[] }, onLine: (line: string) => void): Promise<WslRun>
  stop(distro: string): Promise<void>
  /** Its index file's bytes; empty when there is none. */
  readIndex(distro: string): Promise<Uint8Array>
}

/** `sh` could not find `node` in the distro. */
export const NO_NODE_EXIT = 127

/** What the reader reports about itself for a readout; not part of the API. */
export type ReaderNote =
  | {
      readonly kind: 'sources-loaded'
      readonly state: ConfigRead['state']
      readonly sources: number
      /** Defaults added on a fresh profile. */
      readonly added: number
      /** Folders Rust held open that the config lacked. */
      readonly adopted: number
      /** Saved folders Rust would not open (gone, or moved). */
      readonly unopened: number
      /** Runs dropped from the index because their source is not saved. */
      readonly pruned: number
    }
  | {
      readonly kind: 'snapshot-loaded'
      /** 'none' when there was no file; 'unreadable' when it was not a snapshot. */
      readonly state: 'loaded' | 'none' | 'unreadable'
      readonly bytes: number
      readonly readMs: number
      readonly parseMs: number
      readonly runs: number
      readonly repriced: number
    }
  | { readonly kind: 'snapshot-saved'; readonly bytes: number; readonly ms: number; readonly runs: number }
  /** After each `getRecordView` that opened a run: the runs held and their files' bytes. */
  | { readonly kind: 'records-held'; readonly opened: RunId; readonly runIds: readonly RunId[]; readonly bytes: number; readonly dropped: readonly RunId[] }
  | {
      readonly kind: 'wsl-scanned'
      readonly distro: string
      /** `unreachable`: no index came back, and the sources kept what they had. */
      readonly outcome: 'done' | 'cancelled' | 'busy' | 'unreachable' | 'no-node'
      /** From asking Rust to the reader's exit, in the window's worker. */
      readonly ms: number
      /** The reader's own times, inside WSL. */
      readonly scanMs: number
      readonly loadMs: number
      readonly saveMs: number
      readonly runs: number
      readonly filesRead: number
      readonly bytesRead: number
      readonly changedRuns: number
      readonly removedRuns: number
      readonly why: string
    }
  | { readonly kind: 'snapshot-failed'; readonly why: string }
  | {
      readonly kind: 'scan-settled'
      readonly scanId: string
      readonly outcome: 'done' | 'cancelled' | 'failed'
      readonly runs: number
      readonly files: number
      /** From the cancel to the scan letting go, for a cancelled scan. */
      readonly stopMs: number | null
      readonly changedRuns: number
      readonly removedRuns: number
      /** What the scan asked of the files: listings, stats, reads, bytes (`ScanFilesCounts`). */
      readonly io: Readonly<Record<string, number>>
    }

export interface ReaderPorts {
  /** A fresh view of the files for each scan, so a scan's caches end with it; it stops with `signal`. */
  readonly files: (scan: { readonly signal: AbortSignal; readonly mode: 'incremental' | 'full' }) => FileAccess & {
    readonly counts?: object
  }
  readonly host: ScanHost
  readonly store: SnapshotStore
  readonly emit: (event: ReaderEvent) => void
  readonly note: (note: ReaderNote) => void
  /** A monotonic clock in milliseconds. */
  readonly clock: () => number
  /** Epoch milliseconds. */
  readonly now: () => number
  readonly sources: SourcesPort
  /** The reader inside WSL; without it, WSL sources are read over the share. */
  readonly wsl?: WslReaderPort
  /**
   * The logs kept in app storage. Where an original is gone, its copy is read instead, so a
   * pruned run stays in the index and opens in full. Without it, only originals are read.
   */
  readonly copies?: () => Promise<ReaderCopies>
}

/** At most this many `scan-progress` events a second. */
export const PROGRESS_PER_SECOND = 10
/** The reader spaces them a little wider, so delivery jitter cannot squeeze eleven into a second. */
export const PROGRESS_GAP_MS = 110
/** During a scan, `index-changed` at most once in this many milliseconds. */
export const INDEX_CHANGED_GAP_MS = 1000
/** At most this many `scan-problem` events per scan. */
export const PROBLEMS_PER_SCAN = 100
/** Sources added this close together scan as one. */
export const ADD_SETTLE_MS = 250
/** `getIndexView` replies kept per index version: the range tabs and a few brush or filter states. */
export const INDEX_VIEWS_KEPT = 8
/** Runs `getRecordView` keeps open for the paging calls, and the most their files may hold. */
export const RECORDS_KEPT = 4
export const RECORDS_BYTES_KEPT = 512 * 1024 * 1024
/** A run whose files hold more than this sends `record-progress` while it opens. */
export const RECORD_PROGRESS_BYTES = 8 * 1024 * 1024
/** Runs whose steps and their lines are kept for `getStepDetail`, past the four kept whole. */
export const DETAILS_KEPT = 16
/** `record-progress` comes this often while a large run opens: at least every 250 ms, under ten a second. */
export const RECORD_PROGRESS_MS = 250

/** A run `getRecordView` opened, kept for `getRecordSteps` and `getStepDetail`. */
export interface OpenRecord {
  readonly record: RunRecord
  readonly project: Project
  readonly rows: readonly RecordRow[]
  /** The files as the index knew them when the run opened; a different stamp means it changed. */
  readonly stamp: string
  /** Bytes of the run's files: what the 512 MB cap counts (a guess; the heap is not measured yet). */
  readonly bytes: number
}

/**
 * A run's steps by id, and where each one's lines are, for `getStepDetail`. Kept for the last
 * `DETAILS_KEPT` runs opened, past the four kept whole: a step's detail reads its own two lines
 * again, so it needs no open run.
 */
interface StepLookup {
  readonly steps: ReadonlyMap<StepId, Step>
  readonly sources: ReadonlyMap<StepId, StepSource>
}

type Mode = 'incremental' | 'full'

interface RunningScan {
  readonly id: ScanId
  readonly mode: Mode
  /**
   * The mode asked for, before an empty index made it full. The WSL reader keeps its own
   * index, so only a full scan someone asked for makes it read everything again.
   */
  readonly askedMode: Mode
  readonly sources: readonly Source[]
  readonly startedAt: number
  readonly startClock: number
  readonly controller: AbortController
  readonly progress: Map<SourceId, ScanProgress>
  cancelClock: number | null
  /** The update has finished or stopped: nothing more is read, and a new request must wait. */
  readDone: boolean
  outcome: 'done' | 'cancelled' | 'failed' | null
  /** Settles when the index lets go: the update finished or stopped. */
  readonly stopped: Promise<number>
  readonly done: Promise<void>
}

type Answer<N extends CallName> =
  | { readonly ok: true; readonly value: ReaderCalls[N]['result']; readonly indexVersion?: number }
  | { readonly ok: false; readonly error: ApiError }

const reasonOf = (thrown: unknown): string => (thrown instanceof Error ? thrown.message : String(thrown))
const ms = (n: number): number => Math.max(0, Math.round(n))

/** Sends one queued item per slot, oldest source first, and can wait for the queue to empty. */
export class Pacer {
  readonly #pending = new Map<SourceId, ScanProgress>()
  #last: number
  #timer: ReturnType<typeof setTimeout> | null = null
  #drained: (() => void)[] = []

  /** `last` is when the previous scan sent its last one, so back-to-back scans keep the gap. */
  constructor(
    private readonly gapMs: number,
    private readonly clock: () => number,
    private readonly send: (p: ScanProgress) => void,
    last: number,
  ) {
    this.#last = last
  }

  get last(): number {
    return this.#last
  }

  push(progress: ScanProgress): void {
    this.#pending.set(progress.sourceId, progress)
    if (this.clock() - this.#last < this.gapMs) {
      this.#schedule()
      return
    }
    // Putting a large source together keeps the worker from its timers for a second or more.
    if (this.#timer !== null) clearTimeout(this.#timer)
    this.#flush()
  }

  drain(): Promise<void> {
    if (this.#pending.size === 0) return Promise.resolve()
    return new Promise((resolve) => this.#drained.push(resolve))
  }

  #schedule(): void {
    if (this.#timer !== null || this.#pending.size === 0) return
    const wait = Math.max(0, this.#last + this.gapMs - this.clock())
    this.#timer = setTimeout(() => {
      this.#flush()
    }, wait)
  }

  #flush(): void {
    this.#timer = null
    const first = this.#pending.entries().next()
    if (first.done === true) return
    const [id, progress] = first.value
    this.#pending.delete(id)
    this.#last = this.clock()
    this.send(progress)
    if (this.#pending.size > 0) {
      this.#schedule()
      return
    }
    for (const resolve of this.#drained.splice(0)) resolve()
  }
}

/** Changes whenever a run lands, leaves, grows or gets another cost. Cheap: one pass over the entries. */
function stampOf(index: ScanIndex): string {
  let ended = 0
  let steps = 0
  let tokens = 0
  let priced = 0
  let unpriced = 0
  // In whole millionths of a dollar, so the order of the entries cannot change the sum.
  let cost = 0
  const entries = index.entries()
  for (const e of entries) {
    ended += e.endedAt % 1_000_000_007
    steps += e.stepCount
    tokens += e.tokensTotal
    const estimate = e.costEstimate
    if (estimate.kind === 'priced') priced += 1
    if (estimate.kind === 'unpriced') unpriced += 1
    const known = estimate.kind === 'priced' ? estimate.dollars : estimate.kind === 'unpriced' ? (estimate.partialDollars ?? 0) : 0
    cost += Math.round(known * 1_000_000)
  }
  return [entries.length, ended, steps, tokens, priced, unpriced, cost].join(':')
}

export class ReaderService {
  #index = ScanIndex.fromSnapshot(null)
  #version = 0
  /** The last few `getIndexView` replies, by request, for `#viewsAt`'s index version. */
  readonly #views = new Map<string, IndexView>()
  #viewsAt = -1
  /** `search`'s folded index, built once per index version. */
  #searchIndex: { readonly version: number; readonly index: SearchIndex } | null = null
  #near: { readonly version: number; readonly near: DeliveryNear } | null = null
  /** Runs open for the record page, oldest first. */
  readonly #records = new Map<RunId, OpenRecord>()
  /** Opens under way, so two calls for one run read it once. */
  readonly #recordsOpening = new Map<RunId, { readonly stamp: string; readonly promise: Promise<OpenRecord | { readonly missing: AbsPath } | null> }>()
  /** Each open run's rows for the window and sessions last paged. */
  readonly #filtered = new WeakMap<OpenRecord, { readonly key: string; readonly rows: readonly RecordRow[] }>()
  /** Steps and their lines of the runs opened last, oldest first. */
  readonly #lookups = new Map<RunId, StepLookup>()
  /** WSL-read sources opened to Rust for records or copies. */
  readonly #openedWslSources = new Set<SourceId>()
  #config: SourcesConfig = EMPTY_CONFIG
  /** The saved sources as the scan takes them. */
  #sources: readonly Source[] = []
  #machineName: string | null = null
  /** Hosts of the WSL distros, from the default roots, for a folder added later. */
  #hosts: readonly SourceHost[] = []
  /** The window's probe of the machine and its WSL distros; needed at first launch or to add a folder. */
  #defaults: Promise<SourceDefaults | null> | null = null
  /** How each source's last finished scan went. */
  readonly #health = new Map<SourceId, SourceHealth>()
  /** Pending opens by normalized root. Explicit adds reserve the root with null. */
  readonly #opening = new Map<string, Promise<void> | null>()
  /** Normalized roots being removed, from the config write through native close. */
  readonly #closing = new Map<string, SourceId>()
  /** Writes of the config and the snapshot, one at a time. */
  #writes: Promise<void> = Promise.resolve()
  #scan: RunningScan | null = null
  /** One background copy or purge at a time. */
  #copyTask: Promise<void> | null = null
  #scanCount = 0
  /** Sources waiting for the running scan to end, and the mode they asked for. */
  #queued = new Map<SourceId, Mode>()
  #addTimer: ReturnType<typeof setTimeout> | null = null
  #added = new Set<SourceId>()
  /** The index changed since the snapshot was written (a repricing on load, say). */
  #dirty = false
  /** The latest batch of centers successfully written to the profile. */
  #savedLayoutVersion = 0
  /** Refreshes can join a pending write and use the same saved batch. */
  #layoutCheckpoint: Promise<{ readonly inputs: IndexInputs; readonly indexVersion: number } | null> | null = null
  /** When the last `index-changed` went out, on `ports.clock`. */
  #lastChange = Number.NEGATIVE_INFINITY
  /** When the last `scan-progress` went out, on `ports.clock`. */
  #lastProgress = Number.NEGATIVE_INFINITY
  /** The id promised to a request that queued behind a scan that was ending. */
  #nextId: ScanId | null = null
  readonly #ready: Promise<void>
  /** The saved config could not be read, so fallback settings must stay in memory. */
  #listUnread = false
  /** At launch the saved source list was read, so the sources here are all there are. */
  #listTrusted = false

  constructor(private readonly ports: ReaderPorts) {
    this.#ready = this.#load().then(() => this.#launch())
    ports.sources.onOpened((folders) => {
      void this.#ready.then(() => this.#adopt(folders))
    })
  }

  /** Settles once the snapshot has loaded (or failed to). */
  get ready(): Promise<void> {
    return this.#ready
  }

  get indexVersion(): number {
    return this.#version
  }

  /** The runs in the index now. */
  get runCount(): number {
    return this.#index.entries().length
  }

  /** Settles when the running scan, and any it queued, are over. */
  async idle(): Promise<void> {
    await this.#ready
    while (this.#scan !== null || this.#addTimer !== null || this.#copyTask !== null) {
      if (this.#scan !== null) await this.#scan.done
      else if (this.#copyTask !== null) await this.#copyTask
      else await new Promise((resolve) => setTimeout(resolve, ADD_SETTLE_MS))
    }
  }

  /**
   * The launch: read the saved sources, or start a fresh profile with the default
   * roots the window found; open each folder to the reader; take in any folder Rust
   * already holds; drop the runs of sources no longer saved; then rescan every source.
   */
  async #launch(): Promise<void> {
    const port = this.ports.sources
    let read: ConfigRead
    try {
      read = readSourcesConfig(await port.config.read())
    } catch {
      read = { state: 'unreadable' }
    }
    let config = read.state === 'loaded' ? read.config : EMPTY_CONFIG
    let added = 0
    const defaults = read.state === 'none' ? await this.#probe() : null
    if (defaults !== null) {
      const distros = new Set(defaults.roots.flatMap(({ host }) => host?.kind === 'wsl' ? [host.distro] : []))
      for (const root of defaults.roots) {
        const label = distros.size > 1 && root.host?.kind === 'wsl' ? root.host.distro : defaultLabelOf(root.path, defaults.machineName)
        const next = withSource(
          config,
          { rootPath: absPath(root.path), runner: root.runner, label, host: root.host },
          this.ports.now(),
        )
        if (!next.ok) continue
        config = next.value.config
        added += 1
      }
    }
    // A saved folder that is gone stays saved: its scan finds no root and shows an error. A folder
    // the WSL reader reads is not opened here: opening it touches the share, which hangs when WSL does.
    const refused = await Promise.all(
      config.sources
        .filter((e) => !this.#readInWsl(e))
        .map((e) => port.openFolder(e.rootPath, e.runner).then(() => false, () => true)),
    )
    this.#setConfig(config)
    const held = await port.opened().catch((): readonly SourceFolder[] => [])
    const adoption = this.#adoptInto(held, this.#config)
    this.#setConfig(adoption.config)
    const adopted = adoption.ids
    // A saved list, even an empty one, records that discovery has already run.
    // A config this build cannot read is left on disk, not replaced by the defaults.
    this.#listUnread = read.state === 'unreadable'
    const shouldSave = read.state === 'none'
      ? defaults !== null
      : read.state === 'loaded' && (adopted.length > 0 || read.dropped > 0)
    if (shouldSave) {
      await this.#writeConfig().catch(() => undefined)
    }

    for (const id of this.#config.pendingSourceDeletions ?? []) this.#deleteSourceCopies(id)
    this.#reconcileStoragePolicy()

    const saved = new Set(this.#config.sources.map((e) => e.id))
    // A list that could not be read says nothing about which sources are gone, so their projects keep their places.
    const keepSlots = read.state === 'unreadable'
    this.#listTrusted = !keepSlots
    if (!keepSlots) this.#index.expectSources([...saved])
    let pruned = 0
    for (const id of this.#index.sourceSummaries().keys()) {
      if (saved.has(id)) continue
      pruned += this.#index.removeSource(id, { keepSlots }).removedRunIds.length
    }
    if (pruned > 0) this.#changed('all', 'all')

    this.ports.note({
      kind: 'sources-loaded',
      state: read.state,
      sources: this.#config.sources.length,
      added,
      adopted: adopted.length,
      unopened: refused.filter(Boolean).length,
      pruned,
    })
    if (this.#sources.length > 0) this.#request(this.#sources.map((s) => s.id), 'incremental')
  }

  /** Caches a successful discovery, including a successful empty result. */
  #probe(): Promise<SourceDefaults | null> {
    this.#defaults ??= Promise.resolve()
      .then(() => this.ports.sources.defaults())
      .then((defaults) => {
        this.#machineName = defaults.machineName
        this.#hosts = defaults.roots.flatMap((r) => (r.host === null ? [] : [r.host]))
        return defaults
      })
      .catch(() => {
        this.#defaults = null
        return null
      })
    return this.#defaults
  }

  /** The distro whose reader reads this source, or null when the app reads it itself. */
  #wslDistroOf(entry: SourceEntry | undefined): string | null {
    if (this.ports.wsl === undefined || entry?.host?.kind !== 'wsl') return null
    return /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]/i.test(entry.rootPath) ? entry.host.distro : null
  }

  #readInWsl(entry: SourceEntry): boolean {
    return this.#wslDistroOf(entry) !== null
  }

  #setConfig(config: SourcesConfig): void {
    this.#config = config
    this.#sources = config.sources.map((e) => sourceOf(e, undefined))
    // One added but not scanned yet may hold a log that has just left another.
    if (this.#listTrusted) this.#index.expectSources(config.sources.map((e) => e.id))
    for (const id of [...this.#health.keys()]) if (!config.sources.some((e) => e.id === id)) this.#health.delete(id)
  }

  /** Runs `write` after the writes before it, so two never overlap. */
  #serial<T>(write: () => Promise<T>): Promise<T> {
    const next = this.#writes.then(write, write)
    this.#writes = next.then(() => undefined, () => undefined)
    return next
  }

  #writeConfig(update?: (current: SourcesConfig) => SourcesConfig): Promise<void> {
    return this.#writeConfigResult((current) => ({ config: update?.(current) ?? current, result: undefined }), update === undefined)
  }

  /** Publishes a config change only after its write succeeds, inside the same queue. */
  #writeConfigResult<T>(update: (current: SourcesConfig) => { config: SourcesConfig; result: T }, force = false): Promise<T> {
    return this.#serial(async () => {
      if (this.#listUnread) throw new Error('The saved sources config could not be read. Restart the reader to retry.')
      const { config, result } = update(this.#config)
      if (!force && config === this.#config) return result
      try {
        await this.ports.sources.config.write(encodeSourcesConfig(config))
      } catch (thrown) {
        this.ports.note({ kind: 'snapshot-failed', why: `sources config: ${reasonOf(thrown)}` })
        throw thrown
      }
      if (config !== this.#config) this.#setConfig(config)
      return result
    })
  }

  #canAdopt(folder: SourceFolder, config = this.#config): boolean {
    const root = normalizedRoot(folder.path)
    const id = sourceIdOf(folder.path)
    return !this.#opening.has(root) && !this.#closing.has(root)
      && config.removedSources?.includes(id) !== true && config.pendingSourceDeletions?.includes(id) !== true
      && conflictOf(config, folder.path) === null
  }

  /** Adds each folder Rust holds that the config lacks, with a default label. Returns the new ids. */
  #adoptInto(folders: readonly SourceFolder[], current: SourcesConfig): { config: SourcesConfig; ids: SourceId[] } {
    let config = current
    const ids: SourceId[] = []
    for (const f of folders) {
      if (!this.#canAdopt(f, config)) continue
      const next = withSource(
        config,
        { rootPath: absPath(f.path), runner: f.runner, label: defaultLabelOf(f.path, this.#machineName), host: this.#hostOf(f.path) },
        this.ports.now(),
      )
      if (!next.ok) continue
      config = next.value.config
      ids.push(next.value.entry.id)
    }
    return { config, ids }
  }

  /** A folder opened to the reader while it runs (an older check's `add_source_folder`) joins the sources. */
  async #adopt(folders: readonly SourceFolder[]): Promise<void> {
    // Native events include every held folder. Ignore echoes before awaiting discovery,
    // or a configured folder removed during the wait could look like a new one.
    const candidates = new Set(folders.filter((folder) => this.#canAdopt(folder)).map((folder) => normalizedRoot(folder.path)))
    if (candidates.size === 0) return
    await this.#probe()
    const held = await this.ports.sources.opened().catch((): readonly SourceFolder[] => [])
    const ids = await this.#writeConfigResult((current) => {
      const { config, ids } = this.#adoptInto(held.filter((folder) => candidates.has(normalizedRoot(folder.path))), current)
      return { config, result: ids }
    }).catch(() => [])
    if (ids.length === 0) return
    this.ports.emit({ kind: 'sources-changed' })
    for (const id of ids) this.#added.add(id)
    if (this.#addTimer !== null) return
    // Folders added this close together scan as one.
    this.#addTimer = setTimeout(() => {
      this.#addTimer = null
      const known = new Set(this.#sources.map((x) => x.id))
      const queued = [...this.#added].filter((id) => known.has(id))
      this.#added.clear()
      if (queued.length > 0) this.#request(queued, 'incremental')
    }, ADD_SETTLE_MS)
  }

  /** The host of a folder: its WSL distro, with the home the defaults found there, this computer (a Mac), or Windows. */
  #hostOf(path: string): SourceHost | null {
    const share = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)/i.exec(path)
    if (share === null) return { kind: isLocalPath(path) ? 'local' : 'windows' }
    const distro = (share[1] ?? '').toLowerCase()
    return this.#hosts.find((h) => h.kind === 'wsl' && h.distro.toLowerCase() === distro) ?? null
  }

  #scanningIds(): ReadonlySet<SourceId> {
    const scan = this.#scan
    return new Set(scan === null || scan.readDone ? [] : scan.sources.map((x) => x.id))
  }

  /** The indexed project and file fingerprints used to cache a record. */
  #stampOf(runId: RunId): string {
    const entry = this.#index.entry(runId)
    return [entry?.projectId, ...(entry?.fileFingerprints ?? []).map((f) =>
      f.path + '|' + String(f.sizeBytes) + '|' + String(f.mtimeMs),
    )].join('\n')
  }

  /**
   * The run open for the record page: the one kept, while the index says its files have not
   * changed, or read again. Keeps the last `RECORDS_KEPT`, under `RECORDS_BYTES_KEPT`.
   */
  async #openRecord(runId: RunId): Promise<OpenRecord | { readonly missing: AbsPath } | null> {
    const stamp = this.#stampOf(runId)
    const kept = this.#records.get(runId)
    if (kept?.stamp === stamp) {
      // Most recently used goes last.
      this.#records.delete(runId)
      this.#records.set(runId, kept)
      return kept
    }
    const pending = this.#recordsOpening.get(runId)
    if (pending !== undefined) {
      const result = await pending.promise
      return pending.stamp === stamp && this.#stampOf(runId) === stamp ? result : this.#openRecord(runId)
    }
    const opening = this.#readRecord(runId, stamp).finally(() => this.#recordsOpening.delete(runId))
    this.#recordsOpening.set(runId, { stamp, promise: opening })
    const result = await opening
    return this.#stampOf(runId) === stamp ? result : this.#openRecord(runId)
  }

  async #openWslSource(id: SourceId): Promise<void> {
    const source = this.#config.sources.find((entry) => entry.id === id)
    if (source === undefined || !this.#readInWsl(source) || this.#openedWslSources.has(id)) return
    const { rootPath, runner } = source
    const key = normalizedRoot(rootPath)
    const pending = this.#opening.get(key)
    if (pending === null) return
    if (pending !== undefined) return pending
    const opening = this.ports.sources.openFolder(rootPath, runner).then(async (folders) => {
      if (this.#config.sources.some((entry) => entry.id === id)) {
        this.#openedWslSources.add(id)
      } else {
        const path = folders.find((folder) => sourceIdOf(folder.path) === id)?.path ?? rootPath
        await this.ports.sources.closeFolder(absPath(path)).catch(() => undefined)
      }
    }, () => undefined).finally(() => this.#opening.delete(key))
    this.#opening.set(key, opening)
    await opening
  }

  async #readRecord(runId: RunId, stamp: string): Promise<OpenRecord | { readonly missing: AbsPath } | null> {
    // A source the WSL reader scans was never opened to Rust: opening it touches the share, which
    // hangs when WSL does, so launch leaves it shut (#launch). A record reads its files here,
    // over the share, so it opens the folder now, once.
    const source = this.#config.sources.find((e) => e.id === this.#index.entry(runId)?.sourceId)
    // Rust checks the folder off its main thread, so a hung WSL stalls this open, not the window.
    // A refusal is tried again on the next open; the read then fails as the folder is shut.
    if (source !== undefined) await this.#openWslSource(source.id)
    const controller = new AbortController()
    const files = await this.#files({ signal: controller.signal, mode: 'incremental' })
    let progress = { done: 0, total: 0 }
    // A holder, since the callback below sets it.
    const ticker: { id: ReturnType<typeof setInterval> | null } = { id: null }
    const send = (): void => {
      if (progress.total > RECORD_PROGRESS_BYTES) this.ports.emit({ kind: 'record-progress', runId, bytesDone: progress.done, bytesTotal: progress.total })
    }
    try {
      const opened = await this.#index.openRun(files, this.ports.host, runId, this.#view(), {
        now: instant(this.ports.now()),
        signal: controller.signal,
        onBytes: (done, total) => {
          const first = progress.total === 0
          progress = { done, total }
          if (first && total > RECORD_PROGRESS_BYTES) {
            send()
            ticker.id = setInterval(send, RECORD_PROGRESS_MS)
          }
        },
      })
      if (opened.kind === 'not-found') return null
      if (opened.kind === 'missing') return { missing: opened.path }
      const project = this.#index.projects().find((p) => p.id === opened.record.run.projectId)
      if (project === undefined) return null
      const open: OpenRecord = { record: opened.record, project, rows: rowsOf(opened.record), stamp, bytes: opened.bytes }
      this.#lookups.delete(runId)
      this.#lookups.set(runId, { steps: new Map(opened.record.steps.map((x) => [x.id, x])), sources: opened.sources })
      for (const id of this.#lookups.keys()) {
        if (this.#lookups.size <= DETAILS_KEPT) break
        this.#lookups.delete(id)
      }
      this.#records.delete(runId)
      this.#records.set(runId, open)
      const dropped: RunId[] = []
      let bytes = [...this.#records.values()].reduce((n, r) => n + r.bytes, 0)
      for (const [id, r] of this.#records) {
        if (this.#records.size <= RECORDS_KEPT && bytes <= RECORDS_BYTES_KEPT) break
        if (id === runId) continue
        this.#records.delete(id)
        bytes -= r.bytes
        dropped.push(id)
      }
      this.ports.note({ kind: 'records-held', opened: runId, runIds: [...this.#records.keys()], bytes, dropped })
      return open
    } finally {
      if (ticker.id !== null) clearInterval(ticker.id)
      // The last event says every byte is read, before the reply lands.
      if (progress.total > RECORD_PROGRESS_BYTES) {
        progress = { done: progress.total, total: progress.total }
        send()
      }
    }
  }

  /** The stored copies; `unread` when there may be some, but the storage folder cannot be read. */
  async #copies(): Promise<{ readonly stored: ReaderCopies | null; readonly unread: boolean }> {
    if (this.ports.copies === undefined) return { stored: null, unread: false }
    return this.ports.copies().then((stored) => ({ stored, unread: false }), () => ({ stored: null, unread: true }))
  }

  /** One scan's or one read's view of the logs, with the stored copies behind them. */
  async #files(options: Parameters<ReaderPorts['files']>[0], copies = this.#copies()): Promise<ReturnType<ReaderPorts['files']>> {
    const files = this.ports.files(options)
    const { stored } = await copies
    if (stored === null) return files
    const both = withStoredCopies(files, stored)
    return files.counts === undefined ? both : { ...both, counts: files.counts }
  }

  #view(): readonly Source[] {
    const sums = this.#index.sourceSummaries()
    const scanning = this.#scanningIds()
    return this.#config.sources.map((e) => sourceOf(e, sums.get(e.id), this.#health.get(e.id) ?? HEALTHY, scanning.has(e.id)))
  }

  #viewOf(id: SourceId): Source {
    const found = this.#view().find((x) => x.id === id)
    if (found === undefined) throw new Error(`source ${id} is not saved`)
    return found
  }

  #storageHomes(): readonly StorageHome[] {
    const seen = new Set<string>()
    return this.#config.sources.flatMap((entry) => {
      if (entry.host?.kind !== 'wsl') return []
      const folder = `home-${entry.host.distro.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}`
      const key = `${folder}\0${entry.host.home}`
      if (seen.has(key)) return []
      seen.add(key)
      return [{ folder, path: absPath(entry.host.home) }]
    })
  }

  #copyPlan(patterns: readonly string[]) {
    const pending = new Set(this.#config.pendingSourceDeletions)
    return copyPlanOf(this.#index.snapshot(), this.#view().filter((source) => !pending.has(source.id)), this.#storageHomes(), patterns)
  }

  async #requireCopies(): Promise<ReaderCopies> {
    if (this.ports.copies === undefined) throw new StorageError('App storage is unavailable.')
    try {
      return await this.ports.copies()
    } catch (thrown) {
      throw new StorageError(reasonOf(thrown))
    }
  }

  async #storageViewPolicy(): Promise<StoragePolicy> {
    const saved = this.#config.storagePolicy ?? DEFAULT_STORAGE_POLICY
    const plan = this.#copyPlan(saved.excludePatterns)
    const { stored } = await this.#copies()
    return {
      keepCopy: saved.keepCopy,
      excludePatterns: saved.excludePatterns,
      estimatedCopyBytes: plan.estimatedCopyBytes,
      storedCopyBytes: stored?.storedCopyBytes ?? 0,
    }
  }

  #queueCopy(work: () => Promise<void>): void {
    const previous = this.#copyTask ?? Promise.resolve()
    const queued = previous
      .then(work)
      .catch((thrown: unknown) => {
        this.ports.emit({ kind: 'copy-failed', why: reasonOf(thrown) })
      })
      .finally(() => {
        if (this.#copyTask === queued) this.#copyTask = null
      })
    this.#copyTask = queued
  }

  #copyEligible(): void {
    if (!(this.#config.storagePolicy ?? DEFAULT_STORAGE_POLICY).keepCopy) return
    this.#queueCopy(async () => {
      const policy = this.#config.storagePolicy ?? DEFAULT_STORAGE_POLICY
      if (!policy.keepCopy || policy.purgeStoredCopy) return
      const copies = await this.#requireCopies()
      // Opening a share can hang. Leave roots with no eligible files untouched.
      const candidates = new Set(this.#copyPlan(policy.excludePatterns).files.map((file) => file.sourceId))
      for (const source of this.#config.sources) {
        if (candidates.has(source.id)) await this.#openWslSource(source.id)
      }
      // Policy, source membership, and pending deletions can change while a share opens.
      const current = this.#config.storagePolicy ?? DEFAULT_STORAGE_POLICY
      if (!current.keepCopy || current.purgeStoredCopy) return
      const plan = this.#copyPlan(current.excludePatterns)
      // A later copy task can open sources that became eligible during this one.
      const eligible = plan.files.filter((file) => candidates.has(file.sourceId))
      if (eligible.length === 0) return
      const controller = new AbortController()
      const files = this.ports.files({ signal: controller.signal, mode: 'incremental' })
      try {
        await copies.copy(files, { ...plan, files: eligible }, {
          clock: this.ports.clock,
          onProgress: ({ bytesDone, bytesTotal }) => {
            this.ports.emit({ kind: 'copy-progress', bytesDone, bytesTotal })
          },
        })
      } finally {
        controller.abort()
      }
      this.ports.emit({ kind: 'sources-changed' })
    })
  }

  #deleteSourceCopies(id: SourceId): void {
    this.#queueCopy(async () => {
      if (this.#config.pendingSourceDeletions?.includes(id) !== true) return
      const copies = await this.#requireCopies()
      const targets = copies.copies().filter((row) => row.sourceId === id).map((row) => row.stored)
      if (targets.length > 0) await copies.remove(targets)
      await this.#writeConfig((current) => ({
        ...current,
        pendingSourceDeletions: current.pendingSourceDeletions?.filter((pending) => pending !== id) ?? [],
      }))
      this.ports.emit({ kind: 'sources-changed' })
    })
  }

  /** Apply saved exclusions or a purge after earlier copies settle. */
  #reconcileStoragePolicy(): void {
    const saved = this.#config.storagePolicy ?? DEFAULT_STORAGE_POLICY
    if (!saved.purgeStoredCopy && saved.excludePatterns.length === 0) return
    this.#queueCopy(async () => {
      const policy = this.#config.storagePolicy ?? DEFAULT_STORAGE_POLICY
      if (!policy.purgeStoredCopy && policy.excludePatterns.length === 0) return
      const copies = await this.#requireCopies()
      const stored = policy.purgeStoredCopy
        ? copies.copies().map((row) => row.stored)
        : copies.matching(policy.excludePatterns, this.#index.snapshot()).stored
      if (stored.length > 0) await copies.remove(stored)
      if (policy.purgeStoredCopy) {
        // Settings can change while unlinking. Only clear the completed request.
        await this.#writeConfig((current) => {
          const { keepCopy, excludePatterns } = current.storagePolicy ?? DEFAULT_STORAGE_POLICY
          return { ...current, storagePolicy: { keepCopy, excludePatterns } }
        })
      }
      this.ports.emit({ kind: 'sources-changed' })
    })
  }

  /** Answers one call. Never throws: every failure is an `ApiError`. */
  async handle(id: number, call: CallName, params: unknown): Promise<ReplyMessage> {
    const start = this.ports.clock()
    const fail = (error: ApiError): ReplyMessage => ({ id, ok: false, error })
    try {
      await this.#ready
      const answer = await this.#answer(call, params)
      if (!answer.ok) return fail(answer.error)
      const meta: ReplyMeta = {
        indexVersion: answer.indexVersion ?? this.#version,
        scanning: this.#scan !== null,
        elapsed: duration(ms(this.ports.clock() - start)),
      }
      return { id, ok: true, result: answer.value, meta }
    } catch (thrown) {
      if (thrown instanceof StorageError || thrown instanceof StorageGuardError) return fail({ kind: 'storage-failed', why: reasonOf(thrown) })
      return fail({ kind: 'internal', why: reasonOf(thrown) })
    }
  }

  async #answer(call: CallName, params: unknown): Promise<Answer<CallName>> {
    switch (call) {
      case 'rescanSources': {
        const request = checkRescan(params)
        if (!request.ok) return request
        const known = new Set(this.#sources.map((s) => s.id))
        const ids = request.value.sourceIds ?? this.#sources.map((s) => s.id)
        const missing = ids.find((sid) => !known.has(sid))
        if (missing !== undefined) return { ok: false, error: { kind: 'not-found', what: 'source', id: missing } }
        return { ok: true, value: this.#request(ids, request.value.mode) }
      }
      case 'cancelScan': {
        const request = checkCancelScan(params)
        if (!request.ok) return request
        const scan = this.#scan
        if (scan?.id !== request.value.scanId) {
          return { ok: false, error: { kind: 'not-found', what: 'scan', id: request.value.scanId } }
        }
        // A scan that has already read everything ends as it is; the cancel stops nothing.
        if (!scan.readDone && !scan.controller.signal.aborted) {
          this.#queued.clear()
          scan.cancelClock = this.ports.clock()
          scan.controller.abort()
        }
        await scan.stopped
        return { ok: true, value: { cancelled: scan.outcome === 'cancelled' } }
      }
      case 'getScanStatus': {
        const request = checkNoParams(params)
        if (!request.ok) return request
        return { ok: true, value: this.#status() }
      }
      case 'getRecordView': {
        const request = checkRecordViewRequest(params)
        if (!request.ok) return request
        const { runId } = request.value
        const entry = this.#index.entry(runId)
        if (entry === null) return { ok: false, error: { kind: 'not-found', what: 'run', id: runId } }
        const opened = await this.#openRecord(runId)
        if (opened === null) return { ok: false, error: { kind: 'not-found', what: 'run', id: runId } }
        if ('missing' in opened) return { ok: false, error: { kind: 'log-file-missing', runId, path: opened.missing, row: indexRowOf(entry) } }
        return { ok: true, value: recordViewOf(opened.record, opened.project, opened.rows, opened.stamp) }
      }
      case 'getShareSummary': {
        const request = checkRecordViewRequest(params)
        if (!request.ok) return request
        const { runId } = request.value
        const entry = this.#index.entry(runId)
        const opened = entry === null ? null : await this.#openRecord(runId)
        if (entry === null || opened === null) return { ok: false, error: { kind: 'not-found', what: 'run', id: runId } }
        if ('missing' in opened) return { ok: false, error: { kind: 'log-file-missing', runId, path: opened.missing, row: indexRowOf(entry) } }
        // Every step is here, and the page holds only the first pages of them.
        return { ok: true, value: { body: canonicalOf(shareSummaryOf(opened.record)) } }
      }
      case 'getRecordSteps': {
        const request = checkRecordStepsRequest(params)
        if (!request.ok) return request
        const { runId, window, sessionIds, cursor, limit, failedOnly = false } = request.value
        const kept = this.#records.get(runId)
        if (kept === undefined) return { ok: false, error: { kind: 'not-found', what: 'run', id: runId } }
        const stamp = this.#stampOf(runId)
        const filter: RowFilter = { window, sessionIds, failedOnly }
        const filterKey = filterKeyOf(filter)
        let offset = 0
        if (cursor !== null) {
          const read = readCursor(cursor)
          if (read === null) return { ok: false, error: { kind: 'invalid-request', field: 'cursor', why: 'Expected a cursor from an earlier page' } }
          // The file changed since the cursor was made: its rows may have moved.
          if (read.stampKey !== hashOf(stamp) || kept.stamp !== stamp) return { ok: false, error: { kind: 'stale-cursor', runId } }
          if (read.filterKey !== filterKey) return { ok: false, error: { kind: 'invalid-request', field: 'cursor', why: 'The cursor pages another window or other sessions' } }
          offset = read.offset
        } else if (kept.stamp !== stamp) {
          // The run kept is older than its files: the UI opens it again.
          return { ok: false, error: { kind: 'not-found', what: 'run', id: runId } }
        }
        let filtered = this.#filtered.get(kept)
        if (filtered?.key !== filterKey) {
          filtered = { key: filterKey, rows: rowsIn(kept.rows, filter, kept.record.run.rootSession.id) }
          this.#filtered.set(kept, filtered)
        }
        return { ok: true, value: pageOf(runId, filtered.rows, filter, offset, limit, stamp) }
      }
      case 'getStepDetail': {
        const request = checkStepDetailRequest(params)
        if (!request.ok) return request
        const { runId, stepId } = request.value
        const lookup = this.#lookups.get(runId)
        if (lookup === undefined) return { ok: false, error: { kind: 'not-found', what: 'run', id: runId } }
        const step = lookup.steps.get(stepId)
        const source = lookup.sources.get(stepId)
        if (step === undefined || source === undefined) return { ok: false, error: { kind: 'not-found', what: 'step', id: stepId } }
        const files = await this.#files({ signal: new AbortController().signal, mode: 'incremental' })
        let detail
        try {
          detail = await readStepDetail(files, source)
        } catch (e) {
          // Each port reports a missing file its own way; a stat says whether it is gone.
          const entry = this.#index.entry(runId)
          const gone = (await files.stat(source.call.path).catch(() => undefined)) === null
          if (gone && entry !== null) return { ok: false, error: { kind: 'log-file-missing', runId, path: source.call.path, row: indexRowOf(entry) } }
          throw e
        }
        // The line no longer holds the call: the file was written over since the run opened.
        if (detail === null) return { ok: false, error: { kind: 'not-found', what: 'step', id: stepId } }
        return { ok: true, value: stepDetailOf(step, detail.output, detail.diff) }
      }
      case 'getIndexView': {
        const request = checkIndexViewRequest(params)
        if (!request.ok) return request
        // A reply holds until the index changes; then every cached one goes.
        if (this.#viewsAt !== this.#version) {
          this.#views.clear()
          this.#viewsAt = this.#version
        }
        // The reply's source groups show each source's label and status, and those change without
        // a new index version (adding an empty folder, a scan starting), so they are in the key.
        const sources = this.#view()
        const key = `${indexViewKey(request.value)}\n${sources.map((x) => `${x.id}:${x.label}:${x.status}`).join(',')}`
        const cached = this.#views.get(key)
        if (cached !== undefined) return { ok: true, value: cached }
        const projects = this.#layoutCheckpoint === null ? this.#index.projects() : null
        if (projects === null || this.#index.layoutVersion !== this.#savedLayoutVersion) {
          const batch = await this.#checkpointLayout()
          if (batch === null) return { ok: false, error: { kind: 'internal', why: 'Could not save the Index layout' } }
          const view = indexViewOf(request.value, batch.inputs)
          return view.ok ? { ...view, indexVersion: batch.indexVersion } : view
        }
        const view = indexViewOf(request.value, { entries: this.#index.entries(), projects, sources })
        if (!view.ok) return view
        if (this.#views.size >= INDEX_VIEWS_KEPT) this.#views.delete(this.#views.keys().next().value ?? key)
        this.#views.set(key, view.value)
        return view
      }
      case 'getCompareView': {
        const request = checkCompareViewRequest(params)
        if (!request.ok) return request
        return compareViewOf(request.value, { entries: this.#index.entries(), projects: this.#index.projects() })
      }
      case 'getProjectView': {
        const request = checkProjectViewRequest(params)
        if (!request.ok) return request
        return projectViewOf(request.value, { entries: this.#index.entries(), projects: this.#index.projects() })
      }
      case 'getProjectTrends': {
        const request = checkProjectTrendsRequest(params)
        if (!request.ok) return request
        return projectTrendsOf(request.value, { entries: this.#index.entries(), projects: this.#index.projects() })
      }
      case 'getDeliveryView': {
        const request = checkDeliveryViewRequest(params)
        if (!request.ok) return request
        return deliveryViewOf(request.value, { entries: this.#index.entries() })
      }
      case 'getDeliveryList': {
        const request = checkDeliveryListRequest(params)
        if (!request.ok) return request
        const entries = this.#index.entries()
        if (this.#near?.version !== this.#version) this.#near = { version: this.#version, near: new DeliveryNear(entries) }
        return deliveryListOf(request.value, { entries, projects: this.#index.projects(), near: this.#near.near })
      }
      case 'search': {
        const request = checkSearchRequest(params)
        if (!request.ok) return request
        if (this.#searchIndex?.version !== this.#version) {
          this.#searchIndex = {
            version: this.#version,
            index: new SearchIndex({ entries: this.#index.entries(), projects: this.#index.projects(), sources: this.#view() }),
          }
        }
        return { ok: true, value: this.#searchIndex.index.search(request.value) }
      }
      case 'getSourcesView': {
        const request = checkNoParams(params)
        if (!request.ok) return request
        const { stored } = await this.#copies()
        const storedCopyBytesBySource: Record<string, number> = {}
        for (const row of stored?.copies() ?? []) {
          if (row.complete) storedCopyBytesBySource[row.sourceId] = (storedCopyBytesBySource[row.sourceId] ?? 0) + row.sizeBytes
        }
        return { ok: true, value: sourcesViewOf(this.#view(), await this.#storageViewPolicy(), storedCopyBytesBySource) }
      }
      case 'addSource': {
        const request = checkAddSource(params)
        if (!request.ok) return request
        return this.#addSource(request.value.rootPath, request.value.label)
      }
      case 'relabelSource': {
        const request = checkRelabelSource(params)
        if (!request.ok) return request
        return this.#relabelSource(request.value.sourceId, request.value.label)
      }
      case 'removeSource': {
        const request = checkRemoveSource(params)
        if (!request.ok) return request
        return this.#removeSource(request.value.sourceId, request.value.deleteStoredCopy)
      }
      case 'previewStoragePolicy': {
        const request = checkStoragePolicyPreview(params)
        if (!request.ok) return request
        return { ok: true, value: this.#previewOf(await this.#requireCopies(), request.value.excludePatterns) }
      }
      case 'setStoragePolicy': {
        const request = checkStoragePolicy(params)
        if (!request.ok) return request
        return this.#setStoragePolicy(request.value)
      }
      default:
        return { ok: false, error: { kind: 'internal', why: `${String(call)} is not built yet` } }
    }
  }

  /** Checks the folder, opens it to the reader, saves it, and starts its scan (api `addSource`). */
  async #addSource(rootPath: AbsPath, label: string | null): Promise<Answer<'addSource'>> {
    if (this.#listUnread) throw new Error('The saved sources config could not be read. Restart the reader to retry.')
    const before = conflictOf(this.#config, rootPath)
    if (before !== null) return { ok: false, error: before }
    const key = normalizedRoot(rootPath)
    const id = sourceIdOf(rootPath)
    if (this.#opening.has(key) || this.#closing.has(key)) {
      return { ok: false, error: { kind: 'source-exists', sourceId: id } }
    }
    const runner = runnerOfRoot(rootPath)
    const port = this.ports.sources
    this.#opening.set(key, null)
    // The default label and the folder's host come from the probe.
    await this.#probe()
    try {
      let held: readonly SourceFolder[]
      try {
        held = await port.openFolder(rootPath, runner)
      } catch (thrown) {
        return { ok: false, error: refusalOf(thrown, rootPath) }
      }
      // Rust keeps the folder in its own spelling; the source keeps the same one.
      const kept = absPath(held.find((f) => normalizedRoot(f.path) === key)?.path ?? rootPath)
      // One listing proves the reader can read what Rust opened.
      const probe = new AbortController()
      try {
        await this.ports.files({ signal: probe.signal, mode: 'incremental' }).list(kept)
      } catch (thrown) {
        await port.closeFolder(kept).catch(() => undefined)
        if (thrown instanceof FileAccessError) return { ok: false, error: { kind: 'source-unreadable', path: rootPath, reason: thrown.reason } }
        throw thrown
      } finally {
        probe.abort()
      }
      const conflict = await this.#writeConfigResult((current) => {
        const next = withSource(
          current,
          { rootPath: kept, runner, label: label ?? defaultLabelOf(kept, this.#machineName), host: this.#hostOf(kept) },
          this.ports.now(),
        )
        if (!next.ok) return { config: current, result: next }
        const removedSources = current.removedSources?.filter((removed) => removed !== id)
        return { config: removedSources === undefined ? next.value.config : { ...next.value.config, removedSources }, result: null }
      }).catch(async (thrown: unknown) => {
        await port.closeFolder(kept).catch(() => undefined)
        return { ok: false, error: { kind: 'internal', why: `The source list was not saved: ${reasonOf(thrown)}` } } as const
      })
      if (conflict !== null) return conflict
      const scan = this.#request([id], 'incremental')
      this.ports.emit({ kind: 'sources-changed' })
      return { ok: true, value: { source: this.#viewOf(id), scan } }
    } finally {
      this.#opening.delete(key)
    }
  }

  /** Saves the label and writes it into every run of the source (api `relabelSource`). */
  async #relabelSource(id: SourceId, label: string): Promise<Answer<'relabelSource'>> {
    const entry = this.#config.sources.find((e) => e.id === id)
    if (entry === undefined) return { ok: false, error: { kind: 'not-found', what: 'source', id } }
    if (entry.label !== label) {
      await this.#writeConfig((current) => mapEntries(current, (e) => (e.id === id ? { ...e, label } : e)))
      if (!this.#config.sources.some((source) => source.id === id)) return { ok: false, error: { kind: 'not-found', what: 'source', id } }
      const changed = this.#index.relabelSource(id, label)
      // Each label is a group on the index screens, so a relabel changes them even with no runs.
      this.#changed(changed.changedProjectIds, changed.changedRunIds)
      void this.#serial(() => this.#save())
      this.ports.emit({ kind: 'sources-changed' })
    }
    return { ok: true, value: this.#viewOf(id) }
  }

  #previewOf(copies: ReaderCopies, patterns: readonly string[]): StoragePolicyPreview {
    const matched = copies.matching(patterns, this.#index.snapshot())
    return { matchCount: matched.files, matchBytes: matched.bytes }
  }

  async #setStoragePolicy(request: StoragePolicyRequest): Promise<Answer<'setStoragePolicy'>> {
    const copies = await this.#requireCopies()
    if (request.previewed === undefined) return this.#saveStoragePolicy(request, copies)
    // A running copy can store files the preview did not count, and the save would then delete them.
    if (this.#copyTask !== null) return { ok: false, error: { kind: 'copy-running' } }
    const saving = this.#saveStoragePolicy(request, copies)
    // No copy starts under the old list between the check and the save.
    this.#queueCopy(() => saving.then(() => undefined, () => undefined))
    return saving
  }

  async #saveStoragePolicy(request: StoragePolicyRequest, copies: ReaderCopies): Promise<Answer<'setStoragePolicy'>> {
    const { previewed } = request
    const stale = await this.#writeConfigResult<StoragePolicyPreview | null>((current) => {
      if (previewed !== undefined) {
        const now = this.#previewOf(copies, request.excludePatterns)
        if (now.matchCount !== previewed.matchCount || now.matchBytes !== previewed.matchBytes) return { config: current, result: now }
      }
      const { keepCopy, excludePatterns } = request
      // A later preference save cannot cancel a purge still waiting on storage.
      const pending = current.storagePolicy?.purgeStoredCopy === true || (!keepCopy && request.purgeStoredCopy)
      return { config: { ...current, storagePolicy: { keepCopy, excludePatterns, ...(pending ? { purgeStoredCopy: true } : {}) } }, result: null }
    })
    if (stale !== null) return { ok: false, error: { kind: 'preview-stale', current: stale } }
    this.#reconcileStoragePolicy()
    this.ports.emit({ kind: 'sources-changed' })
    if (request.keepCopy) this.#copyEligible()
    return { ok: true, value: await this.#storageViewPolicy() }
  }

  /** Drops a saved source and its runs while leaving the original folder alone. */
  async #removeSource(id: SourceId, deleteStoredCopy: boolean): Promise<Answer<'removeSource'>> {
    if (!this.#config.sources.some((entry) => entry.id === id)) return { ok: false, error: { kind: 'not-found', what: 'source', id } }
    const copies = deleteStoredCopy ? await this.#requireCopies() : undefined
    const entry = this.#config.sources.find((e) => e.id === id)
    if (entry === undefined || this.#closing.has(normalizedRoot(entry.rootPath))) return { ok: false, error: { kind: 'not-found', what: 'source', id } }
    const scan = this.#scan
    if (scan !== null && !scan.readDone && scan.sources.some((x) => x.id === id)) {
      return { ok: false, error: { kind: 'scan-running', scanId: scan.id } }
    }
    const sourceCopies = copies?.copies().filter((row) => row.sourceId === id) ?? []
    const freedBytes = sourceCopies.filter((row) => row.complete).reduce((n, row) => n + row.sizeBytes, 0)
    const key = normalizedRoot(entry.rootPath)
    this.#closing.set(key, id)
    try {
      await this.#writeConfig((current) => ({
        ...withoutSource(current, id),
        // Native notifications can outlive either the open or the worker.
        removedSources: [...(current.removedSources ?? []), id],
        ...(deleteStoredCopy ? { pendingSourceDeletions: [...new Set([...(current.pendingSourceDeletions ?? []), id])] } : {}),
      }))
      this.#queued.delete(id)
      this.#added.delete(id)
      this.#openedWslSources.delete(id)
      await this.ports.sources.closeFolder(entry.rootPath).catch(() => undefined)
    } finally {
      this.#closing.delete(key)
      this.#next()
    }
    const removal = this.#index.removeSource(id)
    const removedData = removal.removedRunIds.length > 0 || removal.removedFiles > 0
    if (removedData) this.#changed(removal.changedProjectIds, removal.removedRunIds)
    // Removing the last source can release slots even if an earlier scan dropped all its logs.
    if (removedData || this.#config.sources.length === 0) await this.#serial(() => this.#save())
    this.ports.emit({ kind: 'sources-changed' })
    if (deleteStoredCopy) this.#deleteSourceCopies(id)
    return { ok: true, value: { removedRunCount: removal.removedRunIds.length, freedBytes } }
  }

  #status(): ScanStatus | null {
    const scan = this.#scan
    if (scan === null) return null
    return {
      scanId: scan.id,
      mode: scan.mode,
      startedAt: instant(scan.startedAt),
      progress: scan.sources.map((s) => scan.progress.get(s.id) ?? blankProgress(s.id)),
    }
  }

  /** Starts a scan, or joins the one running and queues what it lacks. */
  #request(ids: readonly SourceId[], mode: Mode): ScanTicket {
    const running = this.#scan
    // Wait for a removal to commit or fail before starting another scan of that source.
    // A scan that was cancelled or has read everything is ending: a request after that is a new scan.
    if ([...this.#closing.values()].some((id) => ids.includes(id)) || (running !== null && (running.readDone || running.controller.signal.aborted))) {
      for (const sid of ids) this.#queued.set(sid, mode === 'full' || this.#queued.get(sid) === 'full' ? 'full' : 'incremental')
      this.#nextId ??= this.#newId()
      return { scanId: this.#nextId, sourceIds: [...this.#queued.keys()] }
    }
    if (running !== null) {
      const covered = new Set(running.sources.map((s) => s.id))
      for (const sid of ids) {
        if (covered.has(sid) && (mode === 'incremental' || running.mode === 'full')) continue
        this.#queued.set(sid, mode === 'full' || this.#queued.get(sid) === 'full' ? 'full' : 'incremental')
      }
      return { scanId: running.id, sourceIds: running.sources.map((s) => s.id) }
    }
    const wanted = new Set(ids)
    const sources = this.#sources.filter((s) => wanted.has(s.id))
    // An empty index has nothing to compare against: its first scan is a full one.
    const first = this.#index.entries().length === 0 && this.#index.snapshot().files.length === 0
    const scan = this.#start(sources, first ? 'full' : mode, mode)
    return { scanId: scan.id, sourceIds: scan.sources.map((s) => s.id) }
  }

  #newId(): ScanId {
    this.#scanCount += 1
    return scanId(`scan-${String(Math.round(this.ports.now()))}-${String(this.#scanCount)}`)
  }

  #start(sources: readonly Source[], mode: Mode, askedMode: Mode = mode): RunningScan {
    const now = Math.round(this.ports.now())
    const id = this.#nextId ?? this.#newId()
    this.#nextId = null
    let stop: (at: number) => void = () => undefined
    let finish: () => void = () => undefined
    const scan: RunningScan = {
      id,
      mode,
      askedMode,
      sources,
      startedAt: now,
      startClock: this.ports.clock(),
      controller: new AbortController(),
      progress: new Map(),
      cancelClock: null,
      readDone: false,
      outcome: null,
      stopped: new Promise((resolve) => (stop = resolve)),
      done: new Promise((resolve) => (finish = resolve)),
    }
    this.#scan = scan
    void this.#run(scan, stop).finally(() => {
      this.#scan = null
      finish()
      this.#next()
    })
    return scan
  }

  #next(): void {
    if (this.#queued.size === 0 || this.#scan !== null) return
    if ([...this.#closing.values()].some((id) => this.#queued.has(id))) return
    const queued = [...this.#queued]
    this.#queued.clear()
    const mode: Mode = queued.some(([, m]) => m === 'full') ? 'full' : 'incremental'
    const known = new Set(this.#sources.map((s) => s.id))
    const ids = queued.map(([sid]) => sid).filter((sid) => known.has(sid))
    if (ids.length > 0) this.#request(ids, mode)
  }

  async #run(scan: RunningScan, stop: (at: number) => void): Promise<void> {
    const { emit, clock } = this.ports
    emit({ kind: 'scan-started', scanId: scan.id, sourceIds: scan.sources.map((s) => s.id), mode: scan.mode })

    const pacer = new Pacer(
      PROGRESS_GAP_MS,
      clock,
      (progress) => {
        emit({ kind: 'scan-progress', scanId: scan.id, progress })
      },
      this.#lastProgress,
    )
    const before = stampOf(this.#index)
    const scanMetadata = (): string => {
      const { layout, pendingGitCwds } = this.#index.snapshot()
      return JSON.stringify({ layout, pendingGitCwds })
    }
    const metadataBefore = scanMetadata()
    let seen = before
    const cancelWatch = watchIndexChanges(
      clock,
      () => this.#lastChange,
      () => stampOf(this.#index),
      () => {
        this.#changed('all', 'all')
      },
      INDEX_CHANGED_GAP_MS,
      (current) => {
        seen = current
      },
    )

    const copies = await this.#copies()
    const files = await this.#files({ signal: scan.controller.signal, mode: scan.mode }, Promise.resolve(copies))
    let update: ScanUpdate | null = null
    let outcome: 'done' | 'cancelled' | 'failed' = 'done'
    let error: ApiError | undefined
    const onProgress = (progress: ScanProgress): void => {
      scan.progress.set(progress.sourceId, progress)
      pacer.push(progress)
    }
    const inApp = (sources: readonly Source[]): Promise<ScanUpdate> =>
      this.#index.update(files, this.ports.host, sources, {
        now: instant(scan.startedAt),
        mode: scan.mode,
        verifyCopyContents: false,
        round: scan.id,
        // A run whose original is gone is missing from this scan when its copy cannot be read.
        partial: copies.unread,
        signal: scan.controller.signal,
        clock,
        onProgress,
      })
    try {
      const byDistro = new Map<string, Source[]>()
      const local: Source[] = []
      for (const source of scan.sources) {
        const distro = this.#wslDistroOf(this.#config.sources.find((e) => e.id === source.id))
        if (distro === null) local.push(source)
        else byDistro.set(distro, [...(byDistro.get(distro) ?? []), source])
      }
      const updates: ScanUpdate[] = []
      // The WSL readers run while the app reads its own sources.
      const wsl = [...byDistro].map(([distro, group]) => this.#scanInWsl(scan, distro, group, copies, onProgress, inApp))
      if (local.length > 0) updates.push(await inApp(local))
      updates.push(...(await Promise.all(wsl)))
      update = mergedUpdate(updates)
      if (scan.controller.signal.aborted) throw new Error('cancelled')
    } catch (thrown) {
      if (scan.controller.signal.aborted) outcome = 'cancelled'
      else {
        outcome = 'failed'
        error = { kind: 'internal', why: thrown instanceof FileAccessError ? `${thrown.reason}: ${thrown.message}` : reasonOf(thrown) }
      }
    } finally {
      cancelWatch()
    }
    // A relabel during the scan reached the runs indexed before it; these runs took the old label.
    for (const scanned of scan.sources) {
      const label = this.#config.sources.find((e) => e.id === scanned.id)?.label
      if (label !== undefined && label !== scanned.label) this.#index.relabelSource(scanned.id, label)
    }
    const stoppedAt = clock()
    scan.readDone = true
    scan.outcome = outcome
    stop(stoppedAt)

    await pacer.drain()
    this.#lastProgress = pacer.last
    const after = stampOf(this.#index)
    // The last index-changed of a scan keeps the same gap from the one before it.
    const wait = this.#lastChange + INDEX_CHANGED_GAP_MS - clock()
    if (wait > 0 && (after !== seen || (update !== null && hasChanges(update)))) {
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
    if (update !== null) {
      for (const report of update.problems.slice(0, PROBLEMS_PER_SCAN)) {
        emit({ kind: 'scan-problem', scanId: scan.id, report })
      }
      const runIds = [...update.changedRunIds, ...update.removedRunIds]
      // A full scan forgets its sources' runs first, so the update cannot name the ones that left.
      if (scan.mode === 'full' && (runIds.length > 0 || after !== seen)) this.#changed('all', 'all')
      else if (runIds.length > 0) this.#changed(update.changedProjectIds, runIds)
      else if (after !== seen) this.#changed('all', 'all')
    } else if (after !== seen) {
      this.#changed('all', 'all')
    }

    // A scan can free a slot or finish a Git lookup without changing a run.
    if (this.#dirty || after !== before || scanMetadata() !== metadataBefore || (update !== null && hasChanges(update))) {
      await this.#serial(() => this.#save())
    }
    if (outcome === 'done' && update !== null) await this.#scanned(scan, update)

    const elapsed = duration(ms(clock() - scan.startClock))
    emit(
      error === undefined
        ? { kind: 'scan-finished', scanId: scan.id, outcome, elapsed, indexVersion: this.#version }
        : { kind: 'scan-finished', scanId: scan.id, outcome, elapsed, indexVersion: this.#version, error },
    )
    this.ports.note({
      kind: 'scan-settled',
      scanId: scan.id,
      outcome,
      runs: this.#index.entries().length,
      files: this.#index.snapshot().files.length,
      stopMs: scan.cancelClock === null ? null : ms(stoppedAt - scan.cancelClock),
      changedRuns: update?.changedRunIds.length ?? 0,
      removedRuns: update?.removedRunIds.length ?? 0,
      io: countsOf(files.counts),
    })
  }

  /**
   * One distro's sources, scanned by the reader inside it and taken in whole. Never throws
   * for WSL's sake: a reader that cannot be reached leaves the sources as they were, each
   * with an `io` problem at its root, which the Sources screen shows.
   */
  async #scanInWsl(
    scan: RunningScan,
    distro: string,
    group: readonly Source[],
    copies: { readonly stored: StoredCopies | null; readonly unread: boolean },
    onProgress: (progress: ScanProgress) => void,
    inApp: (sources: readonly Source[]) => Promise<ScanUpdate>,
  ): Promise<ScanUpdate> {
    const port = this.ports.wsl
    if (port === undefined) return await inApp(group)
    const t0 = this.ports.clock()
    const ids = group.map((s) => s.id)
    /** The runs the reader in WSL no longer finds, but the app holds a copy of, or may hold one of. */
    const retain = (path: AbsPath): boolean => copies.unread || (copies.stored?.copyOf(path) ?? null) !== null
    const note = (outcome: Extract<ReaderNote, { kind: 'wsl-scanned' }>['outcome'], why: string, done?: Record<string, unknown>): void => {
      const n = (k: string): number => (typeof done?.[k] === 'number' ? done[k] : 0)
      this.ports.note({
        kind: 'wsl-scanned',
        distro,
        outcome,
        ms: ms(this.ports.clock() - t0),
        scanMs: n('scanMs'),
        loadMs: n('loadMs'),
        saveMs: n('saveMs'),
        runs: n('runs'),
        filesRead: n('filesRead'),
        bytesRead: n('bytesRead'),
        changedRuns: n('changedRuns'),
        removedRuns: n('removedRuns'),
        why,
      })
    }
    const unreachable = async (why: string): Promise<ScanUpdate> => {
      note('unreachable', why)
      const problems = group.map((s) => ({ sourceId: s.id, path: s.rootPath, problem: { kind: 'unreadable' as const, reason: 'io' as const } }))
      // With no runs of these sources here (a fresh profile, or a snapshot of an older format),
      // take what the reader last saved: a reader left running by a window reloaded mid-scan
      // may have finished it. Runs this index holds are kept, since that file can be older.
      const wanted = new Set<SourceId>(ids)
      if (!this.#index.entries().some((e) => wanted.has(e.sourceId))) {
        const saved = await port.readIndex(distro).then(snapshotOf, () => null)
        if (saved !== null) return { ...this.#index.adoptSources(saved, ids, { current: false, retain, round: scan.id }), problems }
      }
      return { changedRunIds: [], removedRunIds: [], changedProjectIds: [], problems }
    }
    // Read the share from here, as the app did before the WSL reader; the launch left these folders closed.
    const fromHere = async (): Promise<ScanUpdate> => {
      await Promise.all(group.map((s) => this.#openWslSource(s.id)))
      return inApp(group)
    }
    const stop = (): void => {
      void port.stop(distro).catch(() => undefined)
    }
    scan.controller.signal.addEventListener('abort', stop)
    let run: WslRun
    try {
      run = await port.scan(
        distro,
        {
          mode: scan.askedMode,
          sources: group.map((s) => ({ id: s.id, label: s.label, runner: s.runner, rootPath: s.rootPath })),
          // The distro's other saved sources: a scan of some must not drop the rest from its index.
          keep: this.#config.sources.filter((e) => !ids.includes(e.id) && this.#wslDistroOf(e) === distro).map((e) => e.id),
        },
        (text) => {
          const line = lineOf(text)
          if (line?.type === 'progress') onProgress(line.progress)
          // A stop sent while this job waited for the distro's turn reached the reader before it.
          else if (line?.type === 'started' && scan.controller.signal.aborted) stop()
        },
      )
    } catch (thrown) {
      if (reasonOf(thrown) === NO_WSL_READER) return await fromHere()
      return await unreachable(reasonOf(thrown))
    } finally {
      scan.controller.signal.removeEventListener('abort', stop)
    }
    const last = run.last === null ? null : lineOf(run.last)
    if (last === null && run.code === NO_NODE_EXIT) {
      // No Node in the distro.
      note('no-node', run.stderr)
      return fromHere()
    }
    if (last === null || last.type === 'failed' || last.type === 'alive' || last.type === 'started' || last.type === 'progress') {
      return unreachable(last?.type === 'failed' ? last.why : `the reader exited ${String(run.code)}: ${run.stderr}`)
    }
    let snapshot: ScanIndexSnapshot | null
    try {
      snapshot = snapshotOf(await port.readIndex(distro))
    } catch (thrown) {
      return await unreachable(`its index could not be read: ${reasonOf(thrown)}`)
    }
    if (snapshot === null) return unreachable('its index is not a snapshot')
    // Cancellation can arrive while the window is reading a completed reader's snapshot.
    const current = last.type === 'done' && !scan.controller.signal.aborted
    const adopted = await this.#index.adoptSourcesWithCopies(snapshot, group, copies.stored, {
      current, retain, round: scan.id, signal: scan.controller.signal,
    })
    if (last.type === 'busy') {
      // Another reader holds the distro's index (an app opened twice): take what it last saved.
      note('busy', `pid ${String(last.pid)}`)
      return adopted
    }
    note(last.type, '', { ...last })
    return { ...adopted, problems: last.type === 'done' ? last.problems : [] }
  }

  /** After a finished scan: when each source was last scanned, and how its files read. */
  async #scanned(scan: RunningScan, update: ScanUpdate): Promise<void> {
    const ids = new Set(scan.sources.map((x) => x.id))
    const at = Math.round(this.ports.now())
    for (const source of scan.sources) {
      const root = normalizedRoot(source.rootPath)
      let unreadableFileCount = 0
      let rootError: SourceHealth['rootError'] = null
      for (const report of update.problems) {
        if (report.sourceId !== source.id || report.problem.kind !== 'unreadable') continue
        if (normalizedRoot(report.path) === root) rootError = report.problem.reason
        else unreadableFileCount += 1
      }
      this.#health.set(source.id, { unreadableFileCount, rootError })
    }
    const scannedAt = (current: SourcesConfig): SourcesConfig => mapEntries(current, (e) => (ids.has(e.id) ? { ...e, lastScannedAt: at } : e))
    if (this.#listUnread) this.#setConfig(scannedAt(this.#config))
    else await this.#writeConfig(scannedAt).catch(() => undefined)
    this.ports.emit({ kind: 'sources-changed' })
    this.#reconcileStoragePolicy()
    this.#copyEligible()
  }

  #changed(projectIds: Extract<ReaderEvent, { kind: 'index-changed' }>['projectIds'], runIds: Extract<ReaderEvent, { kind: 'index-changed' }>['runIds']): void {
    this.#version += 1
    this.#dirty = true
    this.#lastChange = this.ports.clock()
    this.ports.emit({ kind: 'index-changed', indexVersion: this.#version, projectIds, runIds })
  }

  async #load(): Promise<void> {
    const { clock, store, note } = this.ports
    const t0 = clock()
    let bytes: Uint8Array
    try {
      bytes = await store.read()
    } catch (thrown) {
      note({ kind: 'snapshot-failed', why: `read: ${reasonOf(thrown)}` })
      return
    }
    const t1 = clock()
    if (bytes.length === 0) {
      note({ kind: 'snapshot-loaded', state: 'none', bytes: 0, readMs: ms(t1 - t0), parseMs: 0, runs: 0, repriced: 0 })
      return
    }
    const snapshot = snapshotOf(bytes)
    this.#index = ScanIndex.fromSnapshot(snapshot)
    this.#dirty = this.#index.repricedOnLoad > 0
    note({
      kind: 'snapshot-loaded',
      state: snapshot === null ? 'unreadable' : 'loaded',
      bytes: bytes.length,
      readMs: ms(t1 - t0),
      parseMs: ms(clock() - t1),
      runs: this.#index.entries().length,
      repriced: this.#index.repricedOnLoad,
    })
  }

  #checkpointLayout(): Promise<{ readonly inputs: IndexInputs; readonly indexVersion: number } | null> {
    return this.#layoutCheckpoint ??= this.#serial(async () => {
      // Capture the inputs beside the snapshot so a write publishes exactly this batch,
      // even if more projects arrive before it completes.
      const projects = this.#index.projects()
      const inputs = { entries: this.#index.entries(), projects, sources: this.#view() }
      const indexVersion = this.#version
      if (this.#index.layoutVersion !== this.#savedLayoutVersion && !(await this.#save())) return null
      return { inputs, indexVersion }
    }).finally(() => {
      this.#layoutCheckpoint = null
    })
  }

  async #save(): Promise<boolean> {
    const { clock, store, note } = this.ports
    const t0 = clock()
    try {
      const version = this.#version
      const snapshot = this.#index.snapshot()
      const layoutVersion = this.#index.layoutVersion
      const bytes = new TextEncoder().encode(JSON.stringify(snapshot))
      // The store may hand the buffer over to another thread, which empties `bytes` here.
      const size = bytes.length
      await store.write(bytes)
      this.#savedLayoutVersion = layoutVersion
      if (this.#version === version) this.#dirty = false
      note({ kind: 'snapshot-saved', bytes: size, ms: ms(clock() - t0), runs: snapshot.entries.length })
      return true
    } catch (thrown) {
      note({ kind: 'snapshot-failed', why: `write: ${reasonOf(thrown)}` })
      return false
    }
  }
}

/** The snapshot in `bytes`, or null when they are not one. */
function snapshotOf(bytes: Uint8Array): ScanIndexSnapshot | null {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return scanIndexSnapshotOf(parsed)
  } catch {
    return null
  }
}

/** The numeric fields of a file view's counts. */
function countsOf(counts: object | undefined): Readonly<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries(counts ?? {})) if (typeof value === 'number') out[key] = value
  return out
}

/** Several sources' updates as one. */
function mergedUpdate(updates: readonly ScanUpdate[]): ScanUpdate {
  return {
    changedRunIds: updates.flatMap((u) => u.changedRunIds),
    removedRunIds: updates.flatMap((u) => u.removedRunIds),
    changedProjectIds: [...new Set(updates.flatMap((u) => u.changedProjectIds))].sort(),
    problems: updates.flatMap((u) => u.problems),
  }
}

const hasChanges = (u: ScanUpdate): boolean => u.changedRunIds.length > 0 || u.removedRunIds.length > 0

const blankProgress = (sourceId: SourceId): ScanProgress => ({
  sourceId,
  filesDone: 0,
  filesTotal: null,
  bytesDone: 0,
  bytesTotal: null,
  runsIndexed: 0,
})
