/**
 * The scan index: one `ScanIndexEntry` per run, kept between launches, so the
 * Index, Project and Compare screens never open every log.
 *
 * `update` walks each source through `FileAccess`, stats every log file, and
 * reuses entries for current files:
 *
 * - A copy scan verifies the contents of files whose metadata matches. A metadata-only
 *   refresh can reuse their entries without reading the file bodies.
 * - A new file's head is read to place it in a run (`Lineage`): a root's id is
 *   its `RunId`, and a sub-agent joins `lineage.root`. A sub-agent whose root
 *   is not indexed waits until the root appears; while it waits it is a
 *   `FileProblem` of kind `no-root`, not a run.
 * - On a copy scan a changed file is read from `0` and its run assembled again, because an
 *   earlier record can have changed. A metadata-only refresh resumes a warm run's grown file
 *   from its offset; the file's digest covers the lines read before it, so if they have
 *   changed since, `CopyStore` refuses the copy. A file that did not grow is read from `0`.
 * - An `agy` session's folders and parent are in the summaries and `history.jsonl`, not in its
 *   transcript, so every update compares them.
 * - A log or folder that cannot be read may name a folder, so never-copy holds back the run it
 *   belongs to (`#holdBack`). A new Codex log says which run that is only in its text, so one
 *   that cannot be read holds nothing back; it is reported as a problem.
 * - A deleted root takes its run out of the index; a deleted sub-agent file
 *   has its run assembled again without it.
 *
 * **Which runs stay warm.** Claude Code and Codex runs, at most `WARM_RUNS` of
 * them, those with the newest files. An `agy` file's end closes every call
 * still waiting for its result (`assemble/agy-events.ts`), so an `agy` run is
 * always assembled again from `0`. A warm run lives in memory only: a snapshot
 * loaded at the next launch holds entries, not assemblers, so a run that grew
 * between launches is assembled again from its files.
 *
 * **Projects** fold worktrees and group confirmed git-less folders by parent.
 * `ScanHost.gitCommonDir` is called once
 * per distinct `cwd`, in one batch per update, and a `cwd` the snapshot
 * already placed is never asked again. A run's project comes from
 * its root folder. A run with none goes to `unassigned`.
 * Failed Git lookups retry using the recorded root folder without rereading the log.
 *
 * **Galaxy layout.** A project's `galaxyCenter` is set once, the first time the
 * index holds a run of it, and saved in the snapshot's `layout`; `galaxy-layout.ts` holds
 * the rule. A snapshot without a `layout` (an older one) has its projects placed on load.
 * A project missing from the index is proved gone only when every source finishes in one round
 * (`RoundOptions`): each scan ran to its end, reached everything it asked for, and still had its
 * root folder. A scan of one source proves nothing, since a log may have moved to or from another.
 * Until then its slot stays, at the size it last had; then the slot is free.
 * `snapshot().unfinished` carries that across a launch. Every call a scan makes counts, through
 * watched files and host results.
 *
 * **One run in two places.** A folder and a copy of it can both be sources, and one source can
 * hold two copies of a log. A run has one entry, read from one root file; the other copies wait.
 * When that entry goes, a waiting root is the run's only log, so the next scan of its source reads
 * it though it has not changed. Until it is read into an entry, its source is unfinished. That
 * holds for a root the assembler refused too: its project is there, only not in the index.
 *
 * **Repricing.** A snapshot written under another `PRICES_VERSION` is
 * repriced on load or adoption from each entry's session pricing buckets.
 * Those buckets retain model, UTC day, prompt length, speed and whether the
 * write window is known. Format 12 rows keep their place with cost marked
 * unmeasured until a scan can recover those facts.
 *
 * `filesTouched` keeps at most `FILES_TOUCHED_CAP` paths per run, or the
 * snapshot would grow without limit.
 *
 * Pure: every read goes through `FileAccess` and `ScanHost`, the clock comes
 * in as `now` (and, for progress pacing, `clock`), and the index never writes
 * a file. The caller saves `snapshot()`.
 *
 * Written new. No code was copied.
 */

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

import type { GalaxySlot } from './galaxy-layout.js'
import { fitGalaxyRadii, galaxyRadius, placeGalaxies, runsOfRadius } from './galaxy-layout.js'
import type { AgyHistory, AgySummaryRow } from './agy-head.js'
import { agyFoldersOf, agyHistoryFolders, agyLogPathOf, agyRootOf, agySummariesById, readAgyHead } from './agy-head.js'
import { agyRunOf, agySessionFile } from './assemble/agy.js'
import { claudeSessionFile } from './assemble/claude.js'
import { codexRunOf, codexSessionFile } from './assemble/codex.js'
import { claudeMetaPathOf } from './claude-head.js'
import type { RunRecord, SessionFile, StepSource } from './assemble/run-assembler.js'
import { RunAssembler, UNREAD_MTIME } from './assemble/run-assembler.js'
import { claudeLogPathOf, readClaudeHeadFile } from './claude-head.js'
import { codexLogPathOf, readCodexHeadFile } from './codex-head.js'
import type { FileAccessReason } from './errors.js'
import { HeadCache } from './head-cache.js'
import type { JsonRecord } from './head.js'
import { readFact } from './head.js'
import { FileAccessError } from './errors.js'
import { parseAgyLine } from './events/agy.js'
import { parseClaudeLine } from './events/claude.js'
import { parseCodexLine } from './events/codex.js'
import type { NamedFolders } from './events/folders.js'
import { FolderTally, foldersOfText } from './events/folders.js'
import type { DirEntry, FileAccess, FileStat } from './file-access.js'
import { readLines } from './file-access.js'
import { readLineRanges } from './line-ranges.js'
import { COST_KINDS, PRICES_VERSION } from './pricing.js'
import type { AbsPath, Instant, ProjectId, RunId, SessionId, SourceId, StepId } from './primitives.js'
import { absPath, isAbsolutePath, joinPath, projectId, runId } from './primitives.js'
import { costBreakdownOf, costEstimateFromParts, priceCostPart, refreshStoredCostReason, sumCostEstimates } from './rollups.js'
import type { RunnerKind } from './runner.js'
import type { StoredCopies } from './storage/stored-files.js'
import { projectRootOf } from './step-rules.js'
import type { FileFingerprint, ScanIndexEntry } from './types/scan-index.js'
import type { LogFile, Project, Source } from './types/source.js'

/* ----------------------------------------------------------------- types -- */

/**
 * Bumped whenever the snapshot's shape changes; formats without a migration start a full scan.
 *
 * - 2: entries gain `tokensBySession`, and a run's `costEstimate` sums its sessions, so
 *   an unmeasured session counts as unpriced. A format-1 entry holds the old cost, which a
 *   reprice cannot mend without the sessions, so the run is read again.
 * - 3: files gain `cwds` and `metaBytes`, which never-copy and the copy estimate read.
 * - 4: files gain `metaMtimeMs`, so copies can verify Claude sidecars against the scan.
 * - 5: files gain content digests for incremental verification and copy validation.
 * - 6: files gain `hasUnreadCwd`, and `cwds` holds every folder an `agy` session names and
 *   those on lines the parser refuses. A format-5 `cwds` can lack one.
 * - 7: `cwds` holds the folders at any depth of an accepted record, and `hasUnreadCwd` is set
 *   for a log or meta file that could not be read. A format-6 file can lack either.
 * - 8: entries gain `delivery`, which only the logs hold, so every run is read again.
 * - 9: delivery marks are rebuilt with stricter shell and push evidence.
 * - 10: delivery marks are rebuilt to discard push ranges from shared shell output.
 * - 11: delivery marks are rebuilt to keep merges that redirect input or name their method with `-m`.
 * - 12: git-less folders group under their parent, so previous project mappings must be rebuilt.
 * - 13: Codex steps come from its records of what a script did, and exit codes mark failures, so
 *   steps, files touched and delivery marks are read again.
 * - 14: model sums are replaced with pricing buckets that retain per-call billing facts.
 */
export const SCAN_INDEX_FORMAT = 14
const MODEL_TOTALS_FORMAT = 12
const readableFormat = (format: number): boolean =>
  format === SCAN_INDEX_FORMAT || format === MODEL_TOTALS_FORMAT

/** The most `filesTouched` paths one entry keeps. */
export const FILES_TOUCHED_CAP = 500

/** The most runs whose assemblers an index holds between updates. */
export const WARM_RUNS = 32

/** What `ScanIndex.openRun` found. */
export type OpenedRun =
  | {
      readonly kind: 'open'
      readonly record: RunRecord
      /** The run's files as read, the root first; a sub-agent file gone since the scan is left out. */
      readonly files: readonly LogFile[]
      readonly bytes: number
      /** Where each step's call and result lines are, for `readStepDetail`. */
      readonly sources: ReadonlyMap<StepId, StepSource>
    }
  /** The run's root file is gone: Claude Code pruned it. */
  | { readonly kind: 'missing'; readonly path: AbsPath }
  | { readonly kind: 'not-found' }

export interface OpenRunOptions {
  readonly now: Instant
  readonly signal?: AbortSignal
  /** After each chunk read: bytes read so far, and the run's bytes in all. */
  readonly onBytes?: (done: number, total: number) => void
}

/** A file kept in the snapshot that belongs to no entry yet. */
export interface WaitingFile {
  readonly path: AbsPath
  /** The run it would join, when its head names one. */
  readonly runId: RunId | null
}

export interface ScanIndexSnapshot {
  /** `SCAN_INDEX_FORMAT` when written. */
  readonly format: number
  /** `PRICES_VERSION` when written. */
  readonly pricesVersion: string
  readonly files: readonly LogFile[]
  readonly projects: readonly Project[]
  readonly entries: readonly ScanIndexEntry[]
  /** Sub-agent files whose root is not indexed. */
  readonly waiting: readonly WaitingFile[]
  /** Legacy parent groupings that still need a Git answer. */
  readonly pendingGitCwds?: readonly AbsPath[]
  /**
   * The galaxy centers in use, by project. A project with no run here keeps its row while
   * a source that may still hold it is `unfinished`. Absent in older snapshots.
   */
  readonly layout?: readonly GalaxyLayoutRow[]
  /** Present only while some source is unfinished: a scan of it stopped, failed or has not ended. */
  readonly unfinished?: UnfinishedScan
}

/** What a snapshot written before every source finished must remember for the layout. */
export interface UnfinishedScan {
  readonly sources: readonly SourceId[]
  /** Projects holding fewer runs now than when their sources last finished, at that count. */
  readonly runs: readonly { readonly projectId: ProjectId; readonly runs: number }[]
}

/** One project's galaxy center in a snapshot. */
export interface GalaxyLayoutRow {
  readonly projectId: ProjectId
  readonly x: number
  readonly y: number
}

const isLayoutRow = (v: unknown): v is GalaxyLayoutRow =>
  typeof v === 'object' &&
  v !== null &&
  'projectId' in v &&
  typeof v.projectId === 'string' &&
  'x' in v &&
  typeof v.x === 'number' &&
  Number.isFinite(v.x) &&
  'y' in v &&
  typeof v.y === 'number' &&
  Number.isFinite(v.y)

type Loose = Readonly<Record<string, unknown>>

const isObject = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v)
const strings = (v: Loose, ...keys: readonly string[]): boolean => keys.every((k) => typeof v[k] === 'string')
const numbers = (v: Loose, ...keys: readonly string[]): boolean => keys.every((k) => typeof v[k] === 'number')
const arrays = (v: Loose, ...keys: readonly string[]): boolean => keys.every((k) => Array.isArray(v[k]))

/* Each guard checks the fields the index keys on; the rest of a row is trusted, since only this module writes it. */
const isLogFile = (v: unknown): v is LogFile =>
  isObject(v) && strings(v, 'path', 'sourceId', 'runner') && numbers(v, 'sizeBytes', 'mtimeMs', 'byteOffset') &&
  arrays(v, 'cwds') && typeof v['hasUnreadCwd'] === 'boolean' &&
  ['copyDigest', 'scanDigest', 'metaDigest'].every((key) => v[key] === null || typeof v[key] === 'string')
const isProject = (v: unknown): v is Project => isObject(v) && strings(v, 'id', 'name') && arrays(v, 'worktreePaths')
const validCostBreakdown = (value: unknown): boolean =>
  isObject(value) && ['byKind', 'byModel'].every((key) => {
    const rows = value[key]
    return Array.isArray(rows) && rows.every((row: unknown) => isObject(row) &&
      strings(row, 'key') && (key !== 'byKind' || COST_KINDS.some((kind) => kind === row['key'])) &&
      numbers(row, 'tokens') && typeof row['unpriced'] === 'boolean' &&
      (row['dollars'] === undefined || numbers(row, 'dollars')))
  })
const isEntry = (v: unknown): v is ScanIndexEntry =>
  isObject(v) &&
  strings(v, 'runId', 'sourceId', 'projectId', 'runner', 'rootFilePath') &&
  numbers(v, 'startedAt', 'endedAt') &&
  arrays(v, 'fileFingerprints', 'tokensByModel', 'tokensBySession') &&
  isObject(v['costEstimate']) &&
  (v['costBreakdown'] === undefined || validCostBreakdown(v['costBreakdown'])) &&
  (v['rootCwd'] === undefined || v['rootCwd'] === null || (typeof v['rootCwd'] === 'string' && isAbsolutePath(v['rootCwd'])))
const isWaiting = (v: unknown): v is WaitingFile => isObject(v) && strings(v, 'path')

const isRunCount = (v: unknown): v is UnfinishedScan['runs'][number] =>
  isObject(v) && strings(v, 'projectId') && Number.isFinite(v['runs'])
const unfinishedOf = (v: unknown): UnfinishedScan | null =>
  isObject(v) && Array.isArray(v['sources']) && Array.isArray(v['runs'])
    ? { sources: v['sources'].filter((id): id is SourceId => typeof id === 'string'), runs: v['runs'].filter(isRunCount) }
    : null

/**
 * A parsed snapshot file's value as a `ScanIndexSnapshot`, or `null` when its
 * top level is not one. A row that fails its check is dropped, and its run
 * is read again. `fromSnapshot` decides whether to migrate older formats.
 */
export function scanIndexSnapshotOf(value: unknown): ScanIndexSnapshot | null {
  if (!isObject(value)) return null
  const { format, pricesVersion, files, projects, entries, waiting, layout, pendingGitCwds } = value
  if (typeof format !== 'number' || typeof pricesVersion !== 'string') return null
  if (!Array.isArray(files) || !Array.isArray(projects) || !Array.isArray(entries) || !Array.isArray(waiting)) {
    return null
  }
  const unfinished = unfinishedOf(value['unfinished'])
  return {
    format,
    pricesVersion,
    files: files.filter(isLogFile),
    projects: projects.filter(isProject),
    entries: entries.filter(isEntry),
    waiting: waiting.filter(isWaiting),
    ...(Array.isArray(pendingGitCwds)
      ? { pendingGitCwds: pendingGitCwds.filter((cwd): cwd is AbsPath => typeof cwd === 'string' && isAbsolutePath(cwd)) }
      : {}),
    ...(Array.isArray(layout) ? { layout: layout.filter(isLayoutRow) } : {}),
    ...(unfinished === null ? {} : { unfinished }),
  }
}

export interface ScanProgress {
  readonly sourceId: SourceId
  readonly filesDone: number
  /** `null` while the walk is still listing. */
  readonly filesTotal: number | null
  readonly bytesDone: number
  /** `null` until the files to read are known. */
  readonly bytesTotal: number | null
  readonly runsIndexed: number
}

export type FileProblem =
  | { readonly kind: 'unreadable'; readonly reason: FileAccessReason }
  | { readonly kind: 'malformed-lines'; readonly count: number }
  | { readonly kind: 'unknown-events'; readonly count: number }
  /** A sub-agent file whose run has no root file in its source. */
  | { readonly kind: 'no-root'; readonly runId: RunId | null }
  /** The assembler refused the run's events; the run keeps its last entry, if any. */
  | { readonly kind: 'assembly-failed'; readonly why: string }

export interface FileProblemReport {
  readonly sourceId: SourceId
  readonly path: AbsPath
  readonly problem: FileProblem
}

export interface ScanUpdate {
  readonly changedRunIds: readonly RunId[]
  readonly removedRunIds: readonly RunId[]
  readonly changedProjectIds: readonly ProjectId[]
  readonly problems: readonly FileProblemReport[]
}

/** Git’s common directory, null for a confirmed non-repository, or an unqueryable path. */
export type GitLookup = AbsPath | null | 'unsupported'

/** What the index needs from outside the package. Node runs Git; Tauri asks Rust. */
export interface ScanHost {
  /** Runs Git rev-parse. Rejects a failed lookup so the next scan can try again. */
  gitCommonDir(cwd: AbsPath): Promise<GitLookup>
  /**
   * `agy` only: the rows of `conversation_summaries.db` under the source root; `[]` when there is
   * none. Rejects when it is there but cannot be read, so its sessions are held back from a copy
   * and a run that needs them is read again at the next scan.
   */
  agySummaries(root: AbsPath): Promise<readonly AgySummaryRow[]>
}

/** What the index holds for one source: the indexed parts of `Source`. */
export interface SourceSummary {
  readonly runCount: number
  readonly fileCount: number
  readonly totalBytes: number
  readonly minStartedAt: Instant | null
  readonly maxEndedAt: Instant | null
  readonly malformedLineCount: number
  readonly unknownEventCount: number
}

type MutableSummary = { -readonly [K in keyof SourceSummary]: SourceSummary[K] }

/** What `ScanIndex.removeSource` dropped. */
export interface SourceRemoval {
  readonly removedRunIds: readonly RunId[]
  readonly changedProjectIds: readonly ProjectId[]
  readonly removedFiles: number
}

/** What `ScanIndex.relabelSource` changed. */
export interface SourceRelabel {
  readonly changedRunIds: readonly RunId[]
  readonly changedProjectIds: readonly ProjectId[]
}

/**
 * Rounds: slots of absent projects are freed only when every source has finished in one round,
 * since a log can move between two of them. Calls that give the same id are one round; a call that
 * gives none is a round of its own.
 */
export interface RoundOptions {
  readonly round?: string
}

export interface AdoptOptions extends RoundOptions {
  /** False for a snapshot that may be older than the sources: they then count as unfinished. Defaults to true. */
  readonly current?: boolean
  readonly retain?: ((rootFilePath: AbsPath) => boolean) | undefined
  /** Root folders recovered from older stored copies before adoption. */
  readonly retainedCwds?: ReadonlyMap<RunId, AbsPath | null>
}

export interface ScanOptions extends RoundOptions {
  readonly now: Instant
  /** True when `files` may lack logs it should have, as when the stored copies cannot be read. No source then finishes. */
  readonly partial?: boolean
  /** `incremental` may reuse classifications; `full` forgets everything first. */
  readonly mode: 'incremental' | 'full'
  /**
   * Set false for a metadata-only refresh: it trusts size and mtime, and resumes a grown file.
   * A plan made from it is safe, since the store checks each digest, but it can miss a rewrite
   * that a copy scan would find. Defaults to true.
   */
  readonly verifyCopyContents?: boolean
  /** Aborting stops within one file. The index keeps every run it finished, then the update rejects. */
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: ScanProgress) => void
  /**
   * A monotonic clock in milliseconds, such as `performance.now`. With it,
   * `onProgress` fires at most ten times a second; without it, at most once
   * per hundredth of a source's files. Either way it fires as each source
   * ends.
   */
  readonly clock?: () => number
}

/* ----------------------------------------------------------------- state -- */

interface FileState {
  log: LogFile
  /** The run this file belongs to; `null` when its head names none. */
  run: RunId | null
  isRoot: boolean
  /** In its run's entry. A file not yet in one is placed but unread: it waits, or its run failed. */
  indexed: boolean
  /** The assembler refused this root as it is now. Never saved: another build may accept it. */
  refused?: boolean
}

interface WarmSession {
  readonly session: SessionId
  lines: number
  /** Over the complete lines read so far, for a resumed read to go on from. */
  hash: Hash
}

type Hash = ReturnType<typeof sha256.create>

interface WarmRun {
  readonly assembler: RunAssembler
  readonly sessions: Map<AbsPath, WarmSession>
}

interface ProjectState {
  readonly id: ProjectId
  readonly name: string
  readonly repoRoot: AbsPath | null
  readonly cwds: Set<AbsPath>
}

interface Found {
  readonly path: AbsPath
  readonly relative: string
  readonly runner: RunnerKind
}

/** A run to assemble in this update. */
interface Plan {
  readonly run: RunId
  readonly runner: RunnerKind
  /** Root first. */
  readonly paths: AbsPath[]
  cold: boolean
  heads: Map<AbsPath, SessionFile> | null
  cwd: AbsPath | null
}

const UNASSIGNED = projectId('unassigned')
const RESUMABLE: ReadonlySet<RunnerKind> = new Set<RunnerKind>(['claude_code', 'codex'])
const READ_CHUNK_BYTES = 1024 * 1024
const OPEN_RUN_IO_CONCURRENCY = 64
const OPEN_RUN_TRANSCRIPT_BATCH = 16
/** Bounded parallelism for independent file metadata during a first scan. */
const SCAN_FILE_IO_CONCURRENCY = 16
/**
 * How many logs are open for their heads at once. The app sends 32 reads in a message, which is
 * answered when its slowest is done, so this keeps more than one message on its way.
 */
const SCAN_HEAD_IO_CONCURRENCY = 96
/** Bounded parallelism across independent runs; file order within each run stays serial. */
const SCAN_RUN_IO_CONCURRENCY = 16
/** Directory listings are independent within one discovery level. */
const SCAN_DISCOVERY_IO_CONCURRENCY = 64
const PROGRESS_EVERY_MS = 100

async function mapInBatches<T, U>(values: readonly T[], size: number, work: (value: T) => Promise<U>): Promise<U[]> {
  const result: U[] = []
  for (let i = 0; i < values.length; i += size) {
    const batch = values.slice(i, i + size)
    const settled = await Promise.allSettled(batch.map(work))
    const failed = settled.find((row): row is PromiseRejectedResult => row.status === 'rejected')
    if (failed !== undefined) throw failed.reason
    for (const row of settled) {
      if (row.status === 'fulfilled') result.push(row.value)
    }
  }
  return result
}

/**
 * Runs `work` on each value in order, with up to `size` under way at all times: one slow file
 * holds up no other. After a failure it starts no more, waits for those under way, then throws.
 */
async function forEachInWindow<T>(values: readonly T[], size: number, work: (value: T) => Promise<void>): Promise<void> {
  const left = values.values()
  let failed = false
  const lane = async (): Promise<void> => {
    // Every lane takes its next value from the one iterator.
    for (const value of left) {
      try {
        await work(value)
      } catch (thrown) {
        failed = true
        throw thrown
      }
      if (failed) return
    }
  }
  const settled = await Promise.allSettled(Array.from({ length: Math.min(size, values.length) }, lane))
  for (const row of settled) if (row.status === 'rejected') throw row.reason
}

const runIdOf = (runner: RunnerKind, session: SessionId): RunId => runId(`${runner}:${session}`)

const lastSegment = (path: string): string =>
  path.split(/[\\/]/).filter((part) => part.length > 0).at(-1) ?? path

/** Parent directory as the grouping key for a git-less folder. */
function parentFolderOf(path: AbsPath): AbsPath {
  if (/^\\\\[^\\/]+[\\/][^\\/]+[\\/]?$/.test(path)) return path
  const isRoot = path === '/' || /^[A-Za-z]:[\\/]$/.test(path)
  const isPosix = path.startsWith('/')
  const trimmed = isRoot ? path : path.replace(isPosix ? /\/+$/ : /[\\/]+$/, '')
  const parentOf = (value: string): string | null => {
    const separator = isPosix ? value.lastIndexOf('/') : Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'))
    if (separator < 0) return null
    if (separator === 0) return value.slice(0, 1)
    const parent = value.slice(0, separator)
    if (/^[A-Za-z]:$/.test(parent)) return `${parent}${value[separator] ?? '\\'}`
    return parent
  }
  let candidate = parentOf(trimmed)
  while (candidate !== null) {
    try {
      return absPath(candidate)
    } catch {
      candidate = parentOf(candidate)
    }
  }
  return path
}

const reasonOf = (thrown: unknown): string => (thrown instanceof Error ? thrown.message : String(thrown))

/* ------------------------------------------------------------- discovery -- */

/** Which runner wrote the file at `relative`, judged by where it sits; `null` for anything else. */
function runnerAt(relative: string, runner: Source['runner']): RunnerKind | null {
  const claude = (): boolean => claudeLogPathOf(relative) !== null
  const codex = (): boolean => codexLogPathOf(relative) !== null
  const agy = (): boolean => agyLogPathOf(relative) !== null
  switch (runner) {
    case 'claude_code':
      return claude() ? 'claude_code' : null
    case 'codex':
      return codex() ? 'codex' : null
    case 'agy':
      return agy() ? 'agy' : null
    case 'mixed':
      return agy() ? 'agy' : codex() ? 'codex' : claude() ? 'claude_code' : null
  }
}

/** Failures that say what is at a path: no log. Any other leaves that unknown. */
const ANSWERS: ReadonlySet<FileAccessReason> = new Set<FileAccessReason>(['not-found', 'not-a-directory', 'not-a-file'])

/**
 * `files`, with each path it could not reach added to `unreached`. The scan's own handling of a
 * failure stays where it is; this only makes sure that none goes unnoticed.
 */
function watchedFiles(files: FileAccess, unreached: Set<AbsPath>): FileAccess {
  const watch = async <T>(path: AbsPath, call: Promise<T>): Promise<T> => {
    try {
      return await call
    } catch (thrown) {
      if (!(thrown instanceof FileAccessError && ANSWERS.has(thrown.reason))) unreached.add(path)
      throw thrown
    }
  }
  return {
    stat: (path) => watch(path, files.stat(path)),
    list: async (dir) => {
      const entries = await watch(dir, files.list(dir))
      for (const entry of entries) if (entry.unresolved === true) unreached.add(joinPath(dir, entry.name))
      return entries
    },
    readRange: (path, offset, length) => watch(path, files.readRange(path, offset, length)),
  }
}

class Discovery {
  readonly found = new Map<AbsPath, Found>()
  readonly sidecars = new Map<AbsPath, RunId>()

  readonly files: FileAccess
  readonly source: Source
  readonly problems: FileProblemReport[]
  readonly signal: AbortSignal | undefined
  /** Folder listings reported as failures, including a missing source root. */
  readonly unlisted: AbsPath[] = []

  /* Plain fields, not parameter properties: Node's type stripping, which app-check uses, refuses those. */
  constructor(files: FileAccess, source: Source, problems: FileProblemReport[], signal: AbortSignal | undefined) {
    this.files = files
    this.source = source
    this.problems = problems
    this.signal = signal
  }

  /** The entries of `dir`, or `null`. A missing root and any unreadable folder are problems. */
  async list(dir: AbsPath, isRoot: boolean): Promise<readonly DirEntry[] | null> {
    this.signal?.throwIfAborted()
    try {
      return await this.files.list(dir)
    } catch (thrown) {
      if (!(thrown instanceof FileAccessError)) throw thrown
      const quiet = !isRoot && (thrown.reason === 'not-found' || thrown.reason === 'not-a-directory')
      if (!quiet) {
        this.unlisted.push(dir)
        this.problems.push({
          sourceId: this.source.id,
          path: dir,
          problem: { kind: 'unreadable', reason: thrown.reason },
        })
      }
      return null
    }
  }

  add(relative: string): void {
    if (relative.endsWith('.meta.json') && (this.source.runner === 'claude_code' || this.source.runner === 'mixed')) {
      const transcript = relative.slice(0, -'.meta.json'.length) + '.jsonl'
      const at = claudeLogPathOf(transcript)
      if (at?.kind === 'sub-agent') this.sidecars.set(joinPath(this.source.rootPath, transcript), runIdOf('claude_code', at.session))
      return
    }
    const runner = runnerAt(relative, this.source.runner)
    if (runner === null) return
    const path = joinPath(this.source.rootPath, relative)
    this.found.set(path, { path, relative, runner })
  }

  async run(): Promise<ReadonlyMap<AbsPath, Found>> {
    switch (this.source.runner) {
      case 'claude_code':
        await this.#claude()
        break
      case 'agy':
        await this.#agy()
        break
      case 'codex':
      case 'mixed':
        await this.#walk(this.source.rootPath, '', true)
        break
    }
    return this.found
  }

  /** `<slug>/<session>.jsonl` and `<slug>/<session>/subagents/agent-<id>.jsonl` only; never `tool-results/`. */
  async #claude(): Promise<void> {
    const root = this.source.rootPath
    const slugs = (await this.list(root, true))?.filter((entry) => entry.isDirectory) ?? []
    const slugRows = await mapInBatches(slugs, SCAN_DISCOVERY_IO_CONCURRENCY, async (slug) => ({
      slug,
      entries: (await this.list(joinPath(root, slug.name), false)) ?? [],
    }))
    const nested = slugRows.flatMap(({ slug, entries }) =>
      entries
        .filter((entry) => entry.isDirectory)
        .map((entry) => ({ slug, entry, path: joinPath(root, slug.name, entry.name, 'subagents') })),
    )
    const subRows = await mapInBatches(nested, SCAN_DISCOVERY_IO_CONCURRENCY, async (target) => ({
      target,
      entries: (await this.list(target.path, false)) ?? [],
    }))
    const subsByPath = new Map(subRows.map(({ target, entries }) => [target.path, entries]))
    for (const { slug, entries } of slugRows) {
      for (const entry of entries) {
        if (!entry.isDirectory) {
          this.add(`${slug.name}/${entry.name}`)
          continue
        }
        const subagents = joinPath(root, slug.name, entry.name, 'subagents')
        for (const sub of subsByPath.get(subagents) ?? []) {
          if (!sub.isDirectory) this.add(`${slug.name}/${entry.name}/subagents/${sub.name}`)
        }
      }
    }
  }

  /** `brain/<cid>/.system_generated/logs/transcript_full.jsonl`; a folder without one drops out at `stat`. */
  async #agy(): Promise<void> {
    const brain = joinPath(this.source.rootPath, 'brain')
    for (const entry of (await this.list(brain, false)) ?? []) {
      if (entry.isDirectory) this.add(`brain/${entry.name}/.system_generated/logs/transcript_full.jsonl`)
    }
  }

  async #walk(dir: AbsPath, prefix: string, isRoot: boolean): Promise<void> {
    let level = [{ dir, prefix, isRoot }]
    while (level.length > 0) {
      const rows = await mapInBatches(level, SCAN_DISCOVERY_IO_CONCURRENCY, async (current) => ({
        current,
        entries: (await this.list(current.dir, current.isRoot)) ?? [],
      }))
      const next: typeof level = []
      for (const { current, entries } of rows) {
        for (const entry of entries) {
          const relative = current.prefix.length === 0 ? entry.name : `${current.prefix}/${entry.name}`
          if (entry.isDirectory) next.push({ dir: joinPath(current.dir, entry.name), prefix: relative, isRoot: false })
          else this.add(relative)
        }
      }
      level = next
    }
  }
}

const AGY_SUMMARIES = 'conversation_summaries.db'

/** What an Antigravity root says of its sessions' folders and parents. */
interface AgyIndex {
  readonly rows: ReadonlyMap<string, AgySummaryRow>
  readonly history: AgyHistory
  /** One of the two is there and could not be read, so no session's folders are all known. */
  readonly unread: boolean
  readonly rowsUnread: boolean
}

async function agyIndexOf(files: FileAccess, host: ScanHost, root: AbsPath): Promise<AgyIndex> {
  const answer = await host.agySummaries(root).catch(() => null)
  const rowsUnread = answer === null
  let unread = rowsUnread
  const path = joinPath(root, 'history.jsonl')
  const lines: string[] = []
  try {
    // Each port reports a missing file its own way, so a stat says whether there is one.
    const info = await files.stat(path)
    if (info !== null) {
      let end = 0
      for await (const chunk of readLines(files, path, 0)) {
        for (const line of chunk.lines) lines.push(line)
        end = chunk.endOffset
      }
      // The last line counts before its newline is written: it may already name a folder.
      if (info.sizeBytes > end) {
        const rest = await files.readRange(path, end, info.sizeBytes - end)
        lines.push(...new TextDecoder('utf-8').decode(rest).split('\n'))
      }
    }
  } catch {
    unread = true
  }
  return { rows: agySummariesById(answer ?? []), history: agyHistoryFolders(lines), unread, rowsUnread }
}

/** `agySessionFile` over an `AgyIndex`. */
async function agyHeadOf(files: FileAccess, path: AbsPath, agy: AgyIndex, id: SourceId, now: Instant): Promise<SessionFile | null> {
  const head = await agySessionFile(files, path, agy.rows, agy.history, id, now)
  return head === null || !agy.unread ? head : { ...head, file: { ...head.file, hasUnreadCwd: true } }
}

/* --------------------------------------------------------------- feeding -- */

interface FedFile {
  readonly copyDigest: string | null
  readonly scanDigest: string | null
  readonly offset: number
  readonly lines: number
  readonly malformed: number
  readonly unknown: number
  /** The folders the lines read here name. */
  readonly folders: NamedFolders
  readonly hash: Hash
}

/**
 * Streams the lines of `path` from `from` into `assembler` as events of `session`. `before` is
 * the hash of the lines up to `from`, so the digests always cover the file from its start.
 */
async function feedFile(
  files: Pick<FileAccess, 'readRange'>,
  assembler: RunAssembler,
  runner: RunnerKind,
  session: SessionId,
  path: AbsPath,
  from: number,
  linesBefore: number,
  signal: AbortSignal | undefined,
  onBytes: (bytes: number) => void,
  before: Hash = sha256.create(),
): Promise<FedFile> {
  let offset = from
  let lines = linesBefore
  let malformed = 0
  let unknown = 0
  const folders = new FolderTally()
  const onRecord = (record: JsonRecord): void => {
    folders.record(record)
  }
  const options = signal === undefined ? { chunkBytes: READ_CHUNK_BYTES } : { chunkBytes: READ_CHUNK_BYTES, signal }
  // A full read keeps each step's line ranges, so its detail can be read again.
  const full = assembler.keep === 'full'
  const hash = before.clone()
  let complete = hash.clone()
  const hashBytes = (bytes: Uint8Array, lastNewline: number): void => {
    const boundary = lastNewline + 1
    if (boundary > 0) {
      hash.update(bytes.subarray(0, boundary))
      complete = hash.clone()
    }
    hash.update(bytes.subarray(boundary))
  }
  for await (const chunk of readLineRanges(files, path, from, options, full, hashBytes)) {
    const starts = chunk.lineStarts
    for (const [i, line] of chunk.lines.entries()) {
      lines += 1
      if (full) {
        const start = starts[i] ?? chunk.endOffset
        assembler.at({ path, offset: start, length: (starts[i + 1] ?? chunk.endOffset) - start - 1 })
      }
      let kind: 'record' | 'unknown' | 'malformed' | 'blank'
      switch (runner) {
        case 'claude_code': {
          const outcome = parseClaudeLine(line, lines, undefined, onRecord)
          if (outcome.kind === 'record') assembler.addEvent(session, outcome.event)
          kind = outcome.kind
          break
        }
        case 'codex': {
          const outcome = parseCodexLine(line, lines, undefined, onRecord)
          if (outcome.kind === 'record') assembler.addCodexEvent(session, outcome.event)
          kind = outcome.kind
          break
        }
        case 'agy': {
          const outcome = parseAgyLine(line, lines)
          if (outcome.kind === 'record') assembler.addAgyEvent(session, outcome.event)
          kind = outcome.kind
          break
        }
      }
      // An agy transcript names no folder of its own: `agyFoldersOf` has them.
      if (runner !== 'agy' && (kind === 'malformed' || kind === 'unknown')) folders.refused(line)
      if (kind === 'malformed') malformed += 1
      else if (kind === 'unknown') unknown += 1
    }
    onBytes(chunk.endOffset - offset)
    offset = chunk.endOffset
  }
  assembler.at(null)
  assembler.endFile(session)
  return {
    offset, lines, malformed, unknown, folders: folders.folders(),
    hash: complete,
    copyDigest: bytesToHex(complete.clone().digest()),
    scanDigest: bytesToHex(hash.digest()),
  }
}

/** A file's folders once `fed` has been read onto what `base` held. */
const foldersAfter = (base: LogFile, fed: FedFile): Pick<LogFile, 'cwds' | 'hasUnreadCwd'> => ({
  cwds: [...new Set([...base.cwds, ...fed.folders.cwds])],
  hasUnreadCwd: base.hasUnreadCwd || fed.folders.unread,
})

/* ------------------------------------------------------------- the index -- */

/** Per-run summaries kept between launches. */
export class ScanIndex {
  readonly #files = new Map<AbsPath, FileState>()
  readonly #entries = new Map<RunId, ScanIndexEntry>()
  readonly #warm = new Map<RunId, WarmRun>()
  readonly #projects = new Map<ProjectId, ProjectState>()
  readonly #cwdProject = new Map<AbsPath, ProjectId>()
  /** Saved mappings kept while a legacy recheck waits for Git to answer. */
  readonly #pendingGitCwds = new Set<AbsPath>()
  /** Where runs of a `cwd` go while git cannot be asked about it. Never saved, and asked again. */
  readonly #guessedProject = new Map<AbsPath, ProjectId>()
  /** Centers in use: one per project here, and those of absent projects not yet proved gone. */
  readonly #layout = new Map<ProjectId, GalaxySlot>()
  #layoutVersion = 0
  /** Sources whose last scan did not end, or missed something, so a run missing from them may still exist. */
  readonly #unfinished = new Set<SourceId>()
  /** Runs per project when every source was last finished, or more if more were seen since. */
  readonly #layoutRuns = new Map<ProjectId, number>()
  /** Every source known here, scanned or not. */
  #sources = new Set<SourceId>()
  #round: string | null = null
  /** Sources that have finished in this round. */
  readonly #answered = new Set<SourceId>()
  #repriced = 0

  private constructor() {
    /* built by `fromSnapshot` */
  }

  /**
   * A snapshot with an unsupported format starts empty, which forces a full scan. It keeps the
   * snapshot's centers until every source has finished and tells which projects remain.
   */
  static fromSnapshot(snapshot: ScanIndexSnapshot | null): ScanIndex {
    const index = new ScanIndex()
    if (snapshot === null) return index
    if (readableFormat(snapshot.format)) index.#load(snapshot)
    index.#loadLayout(snapshot)
    index.#place(false)
    return index
  }

  /** How many entries `fromSnapshot` updated for a price migration or a legacy cost reason. */
  get repricedOnLoad(): number {
    return this.#repriced
  }

  /** How many runs hold an assembler that a grown file can resume. */
  get warmRuns(): number {
    return this.#warm.size
  }

  entries(): readonly ScanIndexEntry[] {
    return [...this.#entries.values()]
  }

  entry(id: RunId): ScanIndexEntry | null {
    return this.#entries.get(id) ?? null
  }

  /** Advances whenever projects receive new centers. */
  get layoutVersion(): number {
    return this.#layoutVersion
  }

  /** Projects that hold at least one run, with their drawn radius. */
  projects(): readonly Project[] {
    return fitGalaxyRadii(this.#projectsWithNaturalRadii())
  }

  /** Natural radii also preserve the run counts needed when older snapshots migrate. */
  #projectsWithNaturalRadii(): readonly Project[] {
    const runs = new Map<ProjectId, number>()
    for (const e of this.#entries.values()) runs.set(e.projectId, (runs.get(e.projectId) ?? 0) + 1)
    // A live view publishes centers before the scan ends. Absent projects
    // still keep their slots until the scan can settle them.
    if ([...runs.keys()].some((id) => !this.#layout.has(id))) this.#place(false)
    const out: Project[] = []
    for (const [id, galaxyCenter] of this.#layout) {
      const p = this.#projects.get(id)
      const count = runs.get(id)
      if (p === undefined || count === undefined) continue
      out.push({
        id,
        name: p.name,
        repoRoot: p.repoRoot,
        worktreePaths: [...p.cwds].sort(),
        galaxyCenter,
        galaxyRadius: galaxyRadius(count),
      })
    }
    return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }

  /**
   * Reads one indexed run in full (`keep: 'full'`) for the record page: the same
   * heads, parsers and assembler a scan uses, with every step, wait, idle gap and turn kept.
   * The index itself does not change.
   */
  async openRun(files: FileAccess, host: ScanHost, id: RunId, sources: readonly Source[], options: OpenRunOptions): Promise<OpenedRun> {
    const entry = this.#entries.get(id)
    const source = sources.find((x) => x.id === entry?.sourceId)
    const project = this.projects().find((p) => p.id === entry?.projectId)
    if (entry === undefined || source === undefined || project === undefined) return { kind: 'not-found' }
    const paths = [entry.rootFilePath, ...entry.fileFingerprints.map((f) => f.path).filter((p) => p !== entry.rootFilePath)]
    const sizes = new Map<AbsPath, number>()
    const stats: { readonly path: AbsPath; readonly sizeBytes: number; readonly isDirectory: boolean }[] = []
    for (let i = 0; i < paths.length; i += OPEN_RUN_IO_CONCURRENCY) {
      const batch = paths.slice(i, i + OPEN_RUN_IO_CONCURRENCY)
      const got = await Promise.all(
        batch.map(async (path) => {
          const info = await files.stat(path)
          return info === null ? null : { path, sizeBytes: info.sizeBytes, isDirectory: info.isDirectory }
        }),
      )
      stats.push(...got.filter((info): info is (typeof stats)[number] => info !== null))
    }
    for (const stat of stats) {
      if (stat.isDirectory) continue
      sizes.set(stat.path, stat.sizeBytes)
    }
    if (!sizes.has(entry.rootFilePath)) return { kind: 'missing', path: entry.rootFilePath }
    const total = [...sizes.values()].reduce((a, b) => a + b, 0)
    const root = source.rootPath
    const relativeOf = (path: AbsPath): string => path.slice(root.length).replace(/^[\\/]+/, '').replaceAll('\\', '/')
    let agy: Promise<AgyIndex> | null = null
    const headOf = async (path: AbsPath): Promise<SessionFile | null> => {
      switch (entry.runner) {
        case 'claude_code':
          return claudeSessionFile(files, root, relativeOf(path), source.id, options.now)
        case 'codex':
          return codexSessionFile(files, path, source.id, options.now)
        case 'agy':
          return agyHeadOf(files, path, await (agy ??= agyIndexOf(files, host, root)), source.id, options.now)
      }
    }
    const rootHead = await headOf(entry.rootFilePath)
    if (rootHead === null) return { kind: 'missing', path: entry.rootFilePath }
    const heads = new Map<AbsPath, SessionFile>([[entry.rootFilePath, rootHead]])
    const childPaths = paths.slice(1).filter((path) => sizes.has(path))
    for (let i = 0; i < childPaths.length; i += OPEN_RUN_IO_CONCURRENCY) {
      const batch = childPaths.slice(i, i + OPEN_RUN_IO_CONCURRENCY)
      const got = await Promise.all(batch.map(async (path) => [path, await headOf(path)] as const))
      for (const [path, head] of got) if (head !== null) heads.set(path, head)
    }
    const assembler = new RunAssembler(rootHead, { sourceId: source.id, sourceLabel: source.label, project, keep: 'full' })
    const transcripts = paths.flatMap((path) => {
      const head = heads.get(path)
      if (!sizes.has(path) || head === undefined) return []
      if (path !== entry.rootFilePath && head.head.lineage.kind !== 'sub-agent') return []
      return [{ path, head }]
    })
    const read: LogFile[] = []
    let done = 0
    // Keep one chunk per transcript ahead. Feed the shared assembler in path order,
    // with the rest of any large transcript streamed as before.
    for (let i = 0; i < transcripts.length; i += OPEN_RUN_TRANSCRIPT_BATCH) {
      options.signal?.throwIfAborted()
      const batch = transcripts.slice(i, i + OPEN_RUN_TRANSCRIPT_BATCH).map(({ path, head }) => {
        const first = files.readRange(path, 0, READ_CHUNK_BYTES)
        // Surface read errors when their transcript is fed, even if a later read fails first.
        void first.catch(() => undefined)
        return { path, head, first }
      })
      for (const { path, head, first } of batch) {
        if (path !== entry.rootFilePath) assembler.addSession(head)
        const fed = await feedFile({
          readRange: (file, offset, length) => offset === 0 ? first : files.readRange(file, offset, length),
        }, assembler, entry.runner, head.head.sessionId, path, 0, 0, options.signal, (bytes) => {
          done += bytes
          options.onBytes?.(done, total)
        })
        read.push({ ...head.file, ...foldersAfter(head.file, fed), byteOffset: fed.offset, copyDigest: fed.copyDigest, scanDigest: fed.scanDigest, malformedLineCount: fed.malformed, unknownEventCount: fed.unknown })
      }
    }
    return { kind: 'open', record: assembler.finish(), files: read, bytes: total, sources: assembler.stepSources() }
  }

  logFilesOf(id: RunId): readonly LogFile[] {
    const entry = this.#entries.get(id)
    if (entry === undefined) return []
    return entry.fileFingerprints.flatMap((fp) => {
      const state = this.#files.get(fp.path)
      return state === undefined ? [] : [state.log]
    })
  }

  snapshot(): ScanIndexSnapshot {
    const waiting: WaitingFile[] = []
    const byId = (a: { readonly projectId: ProjectId }, b: { readonly projectId: ProjectId }): number =>
      a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0
    for (const [path, state] of this.#files) {
      if (!state.indexed) waiting.push({ path, runId: state.run })
    }
    const entries = this.entries()
    const pendingGitCwds = new Set<AbsPath>()
    if (this.#pendingGitCwds.size > 0) {
      for (const { rootCwd } of entries) {
        if (rootCwd != null && this.#pendingGitCwds.has(rootCwd)) pendingGitCwds.add(rootCwd)
      }
    }
    return {
      format: SCAN_INDEX_FORMAT,
      pricesVersion: PRICES_VERSION,
      files: [...this.#files.values()].map((s) => s.log),
      projects: this.#projectsWithNaturalRadii(),
      entries,
      waiting,
      ...(pendingGitCwds.size === 0 ? {} : { pendingGitCwds: [...pendingGitCwds].sort() }),
      layout: [...this.#layout]
        .map(([projectId, slot]) => ({ projectId, x: slot.x, y: slot.y }))
        .sort(byId),
      ...(this.#unfinished.size === 0
        ? {}
        : { unfinished: { sources: [...this.#unfinished].sort(), runs: this.#missingRuns().sort(byId) } }),
    }
  }

  /** A scan of source `id` ended and missed nothing. */
  #finish(id: SourceId): void {
    this.#unfinished.delete(id)
    this.#answered.add(id)
  }

  /** The projects that held more runs when their sources last finished than they do now. */
  #missingRuns(): { readonly projectId: ProjectId; readonly runs: number }[] {
    const now = new Map<ProjectId, number>()
    for (const e of this.#entries.values()) now.set(e.projectId, (now.get(e.projectId) ?? 0) + 1)
    return [...this.#layoutRuns]
      .filter(([id, runs]) => this.#layout.has(id) && runs > (now.get(id) ?? 0))
      .map(([projectId, runs]) => ({ projectId, runs }))
  }

  /** Starts a round, unless `round` is the one under way. */
  #enterRound(round: string | undefined): void {
    if (round !== undefined && round === this.#round) return
    this.#round = round ?? null
    this.#answered.clear()
  }

  /**
   * Gives a center to every project that holds a run and has none yet. With `settle`, and no
   * source unfinished, it first frees the slots of projects that hold no run. A source with a
   * root file that no entry was read from is unfinished, whatever its last scan said. While a
   * project is absent, so is each source that has not finished in this round: its log may have
   * moved there since that source was last read.
   */
  #place(settle: boolean): void {
    if (settle) for (const state of this.#files.values()) if (this._lacksEntry(state)) this.#unfinished.add(state.log.sourceId)
    const runs = new Map<ProjectId, number>()
    const firstSeen = new Map<ProjectId, number>()
    for (const e of this.#entries.values()) {
      runs.set(e.projectId, (runs.get(e.projectId) ?? 0) + 1)
      const at = Number(e.startedAt)
      const seen = firstSeen.get(e.projectId)
      if (seen === undefined || at < seen) firstSeen.set(e.projectId, at)
    }
    if (settle && [...this.#layout.keys()].some((id) => !runs.has(id))) {
      for (const id of this.#sources) if (!this.#answered.has(id)) this.#unfinished.add(id)
    }
    if (settle && this.#unfinished.size === 0) {
      for (const id of this.#layout.keys()) if (!runs.has(id)) this.#layout.delete(id)
      this.#layoutRuns.clear()
    }
    // Runs an unfinished source has yet to give back still count, so a newcomer clears the whole hull.
    for (const [id, count] of runs) this.#layoutRuns.set(id, Math.max(this.#layoutRuns.get(id) ?? 0, count))
    const fresh = [...runs.keys()]
      .filter((id) => !this.#layout.has(id))
      .map((id) => ({ id, firstSeen: firstSeen.get(id) ?? 0, runs: runs.get(id) ?? 0 }))
    if (fresh.length === 0) return
    const placed = [...this.#layout].map(([id, slot]) => ({ slot, runs: this.#layoutRuns.get(id) ?? 0 }))
    for (const [id, slot] of placeGalaxies(placed, fresh)) this.#layout.set(id, slot)
    this.#layoutVersion += 1
  }

  /**
   * Takes the entries, files and waiting files of sources `wanted` (every source when
   * null) from `snapshot`, and returns the entries as taken. Load and adoption both come
   * through here. Rows that lack per-call billing facts keep their location and
   * wait for a rescan. Complete rows can be repriced without I/O.
   */
  #takeRows(snapshot: ScanIndexSnapshot, wanted: ReadonlySet<SourceId> | null): readonly ScanIndexEntry[] {
    const logs = new Map(snapshot.files.map((f) => [f.path, f]))
    const reprice = snapshot.pricesVersion !== PRICES_VERSION
    const taken: ScanIndexEntry[] = []
    for (const stored of snapshot.entries) {
      if (wanted?.has(stored.sourceId) === false) continue
      const needsRescan = snapshot.format === MODEL_TOTALS_FORMAT || stored.pricingRescanPending === true
      let entry = stored
      if (needsRescan) entry = pricingRescanPending(stored)
      else if (reprice || stored.costBreakdown === undefined) entry = repriced(stored)
      else {
        const costEstimate = refreshStoredCostReason(stored.costEstimate)
        if (costEstimate !== stored.costEstimate) entry = { ...stored, costEstimate }
      }
      taken.push(entry)
      this.#entries.set(entry.runId, entry)
      for (const fp of entry.fileFingerprints) {
        const log = logs.get(fp.path) ?? logOfFingerprint(fp, entry)
        this.#files.set(fp.path, {
          log,
          run: entry.runId,
          isRoot: fp.path === entry.rootFilePath,
          indexed: !needsRescan,
        })
      }
    }
    for (const wait of snapshot.waiting) {
      const log = logs.get(wait.path)
      if (log === undefined || wanted?.has(log.sourceId) === false) continue
      const existing = this.#files.get(wait.path)
      // A file another source of this index holds stays that source's.
      if (existing !== undefined && wanted?.has(existing.log.sourceId) === false) continue
      this.#files.set(wait.path, {
        log,
        run: wait.runId ?? existing?.run ?? null,
        isRoot: existing?.isRoot ?? !log.isSubAgentFile,
        indexed: false,
      })
    }
    // An entry taken here may replace one read from another copy of the log, which then waits.
    const named = new Set([...this.#entries.values()].flatMap((e) => e.fileFingerprints.map((fp) => fp.path)))
    for (const [path, state] of this.#files) if (state.indexed && !named.has(path)) state.indexed = false
    return taken
  }

  #load(snapshot: ScanIndexSnapshot): void {
    const taken = this.#takeRows(snapshot, null)
    // With no source filter, rows are returned in snapshot order.
    this.#repriced = taken.filter((entry, index) => entry !== snapshot.entries[index]).length
    for (const p of snapshot.projects) {
      this.#projects.set(p.id, { id: p.id, name: p.name, repoRoot: p.repoRoot, cwds: new Set(p.worktreePaths) })
      for (const cwd of p.worktreePaths) this.#cwdProject.set(cwd, p.id)
    }
    for (const cwd of snapshot.pendingGitCwds ?? []) this.#pendingGitCwds.add(cwd)
  }

  /** Takes the snapshot's centers, and what is needed to tell an absent project from a removed one. */
  #loadLayout(snapshot: ScanIndexSnapshot): void {
    for (const row of snapshot.layout ?? []) this.#layout.set(row.projectId, { x: row.x, y: row.y })
    for (const id of snapshot.unfinished?.sources ?? []) this.#unfinished.add(id)
    for (const row of snapshot.unfinished?.runs ?? []) this.#layoutRuns.set(row.projectId, row.runs)
    for (const row of [...snapshot.files, ...snapshot.entries]) this.#sources.add(row.sourceId)
    for (const id of this.#unfinished) this.#sources.add(id)
    if (!readableFormat(snapshot.format)) {
      // Its entries are not read, so every source has yet to answer, but its projects' radii still
      // say how large each hull was.
      for (const id of this.#sources) this.#unfinished.add(id)
      for (const p of snapshot.projects) {
        const runs = runsOfRadius(p.galaxyRadius)
        if (runs > (this.#layoutRuns.get(p.id) ?? 0)) this.#layoutRuns.set(p.id, runs)
      }
    }
  }

  /**
   * Names every source there is: after a load, and whenever the list changes. A slot whose project
   * is absent waits for each of them, and a snapshot alone cannot name a source that had no run in
   * it. Sources not named are gone.
   */
  expectSources(ids: readonly SourceId[]): void {
    this.#sources = new Set(ids)
    for (const id of [...this.#unfinished]) if (!this.#sources.has(id)) this.#unfinished.delete(id)
  }

  /**
   * Brings the index up to date with `sources`. Reads changed files and, when
   * needed, the other files of a run that must be assembled again.
   */
  async update(
    files: FileAccess,
    host: ScanHost,
    sources: readonly Source[],
    options: ScanOptions,
  ): Promise<ScanUpdate> {
    this.#enterRound(options.round)
    for (const { id } of sources) {
      this.#sources.add(id)
      this.#unfinished.add(id)
      this.#answered.delete(id)
    }
    if (options.mode === 'full') this.#forget(sources)
    const changed = new Set<RunId>()
    const removed = new Set<RunId>()
    const projectsTouched = new Set<ProjectId>()
    const problems: FileProblemReport[] = []
    const newest = new Map<RunId, number>()
    const finished: SourceId[] = []
    const refreshProjects = (): void => {
      for (const [id, entry] of this.#entries) {
        const placed = this.#withResolvedProject(entry)
        if (placed === entry) continue
        this.#entries.set(id, placed)
        changed.add(id)
        projectsTouched.add(entry.projectId)
        projectsTouched.add(placed.projectId)
      }
    }

    const tallies: Tallies = { changed, removed, projectsTouched, newest }
    const headCache = new HeadCache()
    const scans = sources.map((source) => new SourceScan(this, files, host, source, options, tallies, headCache))
    /*
     * Opening a log for the first time is the slow part of a first scan: a virus scanner reads it
     * before the app may. So later sources are found and opened while earlier ones are assembled.
     * Neither step changes the index; `run` does, one source at a time and in order.
     */
    let stopped = false
    const findAll = async (): Promise<void> => {
      for (const scan of scans) if (!stopped) await scan.find()
    }
    const openAll = async (): Promise<void> => {
      // What the first source lost leaves the index before any log is opened.
      await scans[0]?.compare()
      for (const scan of scans) if (!stopped) await scan.openNew()
    }
    const ahead = Promise.allSettled([findAll(), openAll()])
    try {
      for (const scan of scans) {
        const whole = await scan.run()
        problems.push(...scan.problems)
        scan.release()
        if (whole) finished.push(scan.source.id)
      }
      options.signal?.throwIfAborted()
    } catch (thrown) {
      stopped = true
      await ahead
      if (options.signal?.aborted === true) this.#forgetUnfinished()
      refreshProjects()
      // Place the last projects before saving a partial scan.
      this.#place(false)
      throw thrown
    }
    this.#coolDown(newest)
    for (const id of finished) this.#finish(id)
    refreshProjects()
    this.#place(true)

    for (const [path, state] of this.#files) {
      if (state.indexed || (state.run !== null && this.#entries.has(state.run))) continue
      problems.push({ sourceId: state.log.sourceId, path, problem: { kind: 'no-root', runId: state.run } })
    }

    return {
      changedRunIds: [...changed].filter((id) => !removed.has(id) || this.#entries.has(id)),
      removedRunIds: [...removed].filter((id) => !this.#entries.has(id)),
      changedProjectIds: [...projectsTouched].sort(),
      problems,
    }
  }

  /**
   * What the index holds for each source, for the Sources screen. One pass over
   * the files and the entries; a source with nothing indexed is absent.
   */
  sourceSummaries(): ReadonlyMap<SourceId, SourceSummary> {
    const out = new Map<SourceId, MutableSummary>()
    const of = (id: SourceId): MutableSummary => {
      let found = out.get(id)
      if (found === undefined) {
        found = {
          runCount: 0,
          fileCount: 0,
          totalBytes: 0,
          minStartedAt: null,
          maxEndedAt: null,
          malformedLineCount: 0,
          unknownEventCount: 0,
        }
        out.set(id, found)
      }
      return found
    }
    for (const state of this.#files.values()) {
      const s = of(state.log.sourceId)
      s.fileCount += 1
      s.totalBytes += state.log.sizeBytes
      s.malformedLineCount += state.log.malformedLineCount
      s.unknownEventCount += state.log.unknownEventCount
    }
    for (const e of this.#entries.values()) {
      const s = of(e.sourceId)
      s.runCount += 1
      if (s.minStartedAt === null || e.startedAt < s.minStartedAt) s.minStartedAt = e.startedAt
      if (s.maxEndedAt === null || e.endedAt > s.maxEndedAt) s.maxEndedAt = e.endedAt
    }
    return out
  }

  /**
   * Drops every file and run of source `id` (`removeSource`). Projects left with
   * no run stay known but out of `projects()`, so a source added back finds them again.
   * Their galaxy slots wait only for the sources left, one of which may hold the logs now. With
   * `keepSlots`, for a removal that may not be the person's, the source itself still counts as
   * unfinished, until a later `expectSources`.
   */
  removeSource(id: SourceId, options: { readonly keepSlots: boolean } = { keepSlots: false }): SourceRemoval {
    const removedRunIds: RunId[] = []
    const projects = new Set<ProjectId>()
    let removedFiles = 0
    for (const [path, state] of [...this.#files]) {
      if (state.log.sourceId !== id) continue
      this.#files.delete(path)
      removedFiles += 1
    }
    for (const [runId, entry] of [...this.#entries]) {
      if (entry.sourceId !== id) continue
      this.#entries.delete(runId)
      this.#warm.delete(runId)
      removedRunIds.push(runId)
      projects.add(entry.projectId)
    }
    if (options.keepSlots) this.#unfinished.add(id)
    else {
      this.#unfinished.delete(id)
      this.#sources.delete(id)
    }
    this.#enterRound(undefined)
    this.#place(true)
    return { removedRunIds, changedProjectIds: [...projects].sort(), removedFiles }
  }

  /**
   * Writes `label` into each run of source `id` (`relabelSource`) and returns the
   * runs it changed. Their warm assemblers hold the old label, so they go cold: the next
   * change to such a run reads it again under the new one.
   */
  relabelSource(id: SourceId, label: string): SourceRelabel {
    const changedRunIds: RunId[] = []
    const projects = new Set<ProjectId>()
    for (const [runId, entry] of this.#entries) {
      if (entry.sourceId !== id) continue
      this.#warm.delete(runId)
      if (entry.sourceLabel === label) continue
      this.#entries.set(runId, { ...entry, sourceLabel: label })
      changedRunIds.push(runId)
      projects.add(entry.projectId)
    }
    return { changedRunIds, changedProjectIds: [...projects].sort() }
  }

  /**
   * An older entry lacks its root folder. For the copies that will survive adoption,
   * recover it from their headers once. The copy is read directly through storage.
   */
  async adoptSourcesWithCopies(
    snapshot: ScanIndexSnapshot,
    sources: readonly Source[],
    copies: StoredCopies | null,
    options: AdoptOptions & { readonly signal?: AbortSignal } = {},
  ): Promise<ScanUpdate> {
    const ids = sources.map((source) => source.id)
    const adopt = (ready: AdoptOptions): ScanUpdate =>
      this.adoptSources(snapshot, ids, options.signal?.aborted === true ? { ...ready, current: false } : ready)
    if (copies === null || snapshot.format !== SCAN_INDEX_FORMAT) return adopt(options)
    const legacy = [...this.#entries.values()].filter((entry) =>
      entry.rootCwd === undefined && ids.includes(entry.sourceId) && options.retain?.(entry.rootFilePath) === true,
    )
    if (legacy.length === 0) return adopt(options)
    const read = new Set(snapshot.entries.flatMap((entry) => entry.fileFingerprints.map((file) => file.path)))
    const retainedCwds = new Map<RunId, AbsPath | null>()
    for (const entry of legacy) {
      if (options.signal?.aborted === true) break
      if (read.has(entry.rootFilePath)) continue
      const source = sources.find(({ id }) => id === entry.sourceId)
      const copy = source === undefined ? null : copies.copyOf(entry.rootFilePath)
      if (source === undefined || copy === null) continue
      const log = this.#files.get(entry.rootFilePath)?.log
      if (copy.sizeBytes !== log?.sizeBytes || copy.mtimeMs !== log.mtimeMs) continue
      if (log.copyDigest !== null && copy.copyDigest !== undefined && copy.copyDigest !== log.copyDigest) continue

      if (entry.runner === 'agy') {
        // The transcript has no workspace. Use the stored ordering used when its rows are absent.
        const cwd = log.cwds[0]
        if (cwd !== undefined && !log.hasUnreadCwd && this.#cwdProject.get(cwd) === entry.projectId) retainedCwds.set(entry.runId, cwd)
        continue
      }
      const files: FileAccess = {
        stat: (path) => Promise.resolve(path === copy.original ? copies.statCopyOf(path) : null),
        list: () => Promise.resolve([]),
        readRange: (path, offset, length) => path === copy.original
          ? copies.readCopy(copy, offset, length)
          : Promise.reject(FileAccessError.of('not-found', path)),
      }
      const relative = entry.rootFilePath.slice(source.rootPath.length).replace(/^[\\/]+/, '').replaceAll('\\', '/')
      const head = await (entry.runner === 'claude_code'
        ? readClaudeHeadFile(files, source.rootPath, relative)
        : readCodexHeadFile(files, entry.rootFilePath)).catch(() => null)
      if (head?.kind === 'head') retainedCwds.set(entry.runId, head.head.cwd.kind === 'read' ? head.head.cwd.value : null)
    }
    return adopt({ ...options, retainedCwds })
  }

  /**
   * Takes the files and runs of sources `ids` from `snapshot`, in place of what this
   * index holds for them; every other source stays as it is. Another reader scanned
   * those sources (the app's WSL reader writes such a snapshot), so this reads no file.
   * Rows of other sources in `snapshot` are ignored. A snapshot of an unsupported `format`
   * holds nothing usable and changes nothing. Legacy pricing rows are unmeasured
   * until a scan rereads them. Projects merge: a cwd takes the
   * snapshot's answer and leaves the project that held it; a project keeps its other cwds.
   *
   * Pass `current: false` for a snapshot that may be older than the sources: a project it
   * lacks then keeps its galaxy center until a scan of them finishes.
   *
   * A run the snapshot lacks stays when `retain` answers true for its root file: the app
   * holds a copy of it, which the other reader, reading only the originals, cannot see.
   */
  adoptSources(snapshot: ScanIndexSnapshot, ids: readonly SourceId[], options: AdoptOptions = {}): ScanUpdate {
    const empty: ScanUpdate = { changedRunIds: [], removedRunIds: [], changedProjectIds: [], problems: [] }
    if (!readableFormat(snapshot.format)) return empty
    const wanted = new Set(ids)
    const before = new Map<RunId, ScanIndexEntry>()
    for (const [id, entry] of this.#entries) if (wanted.has(entry.sourceId)) before.set(id, entry)
    const theirs = new Set(snapshot.entries.map((e) => e.runId))
    // A log the snapshot reads into another run is not a run it lacks.
    const read = new Set(snapshot.entries.flatMap((e) => e.fileFingerprints.map((f) => f.path)))
    const kept = [...before.values()].filter(
      (e) => !theirs.has(e.runId) && !read.has(e.rootFilePath) && options.retain?.(e.rootFilePath) === true,
    )
    const keptFiles = kept.flatMap((e) => e.fileFingerprints).flatMap((f) => this.#files.get(f.path) ?? [])

    for (const [path, state] of [...this.#files]) if (wanted.has(state.log.sourceId)) this.#files.delete(path)
    for (const id of before.keys()) {
      this.#entries.delete(id)
      this.#warm.delete(id)
    }

    const after = new Map(this.#takeRows(snapshot, wanted).map((entry) => [entry.runId, entry]))
    const pendingGitCwds = new Set(snapshot.pendingGitCwds)
    for (const p of snapshot.projects) {
      const known = this.#projects.get(p.id)
      if (known === undefined) {
        this.#projects.set(p.id, { id: p.id, name: p.name, repoRoot: p.repoRoot, cwds: new Set(p.worktreePaths) })
      } else {
        for (const cwd of p.worktreePaths) known.cwds.add(cwd)
      }
      for (const cwd of p.worktreePaths) {
        const old = this.#cwdProject.get(cwd)
        if (old !== undefined && old !== p.id) this.#projects.get(old)?.cwds.delete(cwd)
        this.#cwdProject.set(cwd, p.id)
        this.#guessedProject.delete(cwd)
        if (pendingGitCwds.has(cwd)) this.#pendingGitCwds.add(cwd)
        else this.#pendingGitCwds.delete(cwd)
      }
    }

    for (const entry of kept) {
      const rootCwd = options.retainedCwds?.get(entry.runId)
      const placed = this.#withResolvedProject(rootCwd === undefined ? entry : { ...entry, rootCwd })
      after.set(entry.runId, placed)
      this.#entries.set(entry.runId, placed)
    }
    for (const state of keptFiles) this.#files.set(state.log.path, state)

    this.#enterRound(options.round)
    // The snapshot's own layout is another index's: centers here are this index's to give.
    // Whether the sources finished is the snapshot's to say: a cancelled reader saves part of one.
    const unfinished = new Set(snapshot.unfinished?.sources)
    for (const id of ids) {
      this.#sources.add(id)
      if (options.current !== false && !unfinished.has(id)) this.#finish(id)
      else {
        this.#unfinished.add(id)
        this.#answered.delete(id)
      }
    }
    this.#place(true)

    const changed: RunId[] = []
    const removed: RunId[] = []
    const projects = new Set<ProjectId>()
    for (const [id, entry] of after) {
      const old = before.get(id)
      if (old !== undefined && JSON.stringify(old) === JSON.stringify(entry)) continue
      changed.push(id)
      projects.add(entry.projectId)
      if (old !== undefined) projects.add(old.projectId)
    }
    for (const [id, old] of before) {
      if (after.has(id)) continue
      removed.push(id)
      projects.add(old.projectId)
    }
    return { changedRunIds: changed.sort(), removedRunIds: removed.sort(), changedProjectIds: [...projects].sort(), problems: [] }
  }

  /**
   * Forgets what `sources` hold before a full update. When they hold all of the
   * index, it starts empty, projects and all; otherwise the other sources' runs stay.
   */
  #forget(sources: readonly Source[]): void {
    const ids = new Set(sources.map((s) => s.id))
    const all =
      [...this.#files.values()].every((s) => ids.has(s.log.sourceId)) &&
      [...this.#entries.values()].every((e) => ids.has(e.sourceId))
    if (all) {
      this.#files.clear()
      this.#entries.clear()
      this.#warm.clear()
      this.#projects.clear()
      this.#cwdProject.clear()
      this.#pendingGitCwds.clear()
      this.#guessedProject.clear()
      return
    }
    for (const [path, state] of [...this.#files]) if (ids.has(state.log.sourceId)) this.#files.delete(path)
    for (const [id, entry] of [...this.#entries]) {
      if (!ids.has(entry.sourceId)) continue
      this.#entries.delete(id)
      this.#warm.delete(id)
    }
  }

  /**
   * After an abort, forgets each root file the update placed but never indexed.
   * Kept, it would wait unchanged in the snapshot, and no later update would read it.
   * A root whose assembly failed in a finished update stays, as before, until it changes.
   */
  #forgetUnfinished(): void {
    for (const [path, state] of [...this.#files]) {
      if (state.isRoot && !state.indexed && (state.run === null || !this.#entries.has(state.run))) {
        this.#files.delete(path)
      }
    }
  }

  /** Keeps at most `WARM_RUNS` warm runs: those whose files were written last. */
  #coolDown(newest: ReadonlyMap<RunId, number>): void {
    if (this.#warm.size <= WARM_RUNS) return
    const age = (id: RunId): number => newest.get(id) ?? this.#entries.get(id)?.endedAt ?? 0
    const keep = new Set([...this.#warm.keys()].sort((a, b) => age(b) - age(a)).slice(0, WARM_RUNS))
    for (const id of [...this.#warm.keys()]) if (!keep.has(id)) this.#warm.delete(id)
  }

  /* --------------------------------------------- state for SourceScan -- */

  /** @internal */
  get _files(): Map<AbsPath, FileState> {
    return this.#files
  }

  /** @internal */
  get _entries(): Map<RunId, ScanIndexEntry> {
    return this.#entries
  }

  /** @internal */
  get _warm(): Map<RunId, WarmRun> {
    return this.#warm
  }

  /** @internal True for a root file whose run is not in the index: its log is there, but no entry says so. */
  _lacksEntry(state: FileState): boolean {
    return state.isRoot && state.run !== null && !this.#entries.has(state.run)
  }

  /** @internal Asks the host about new folders and legacy parent groupings in one batch. */
  async _resolveCwds(host: ScanHost, cwds: Iterable<AbsPath>, recheck: ReadonlySet<AbsPath>): Promise<void> {
    const unknown = [...new Set(cwds)].filter((cwd) => {
      const previous = this.#cwdProject.get(cwd)
      return previous === undefined || this.#pendingGitCwds.has(cwd) ||
        (recheck.has(cwd) && this.#projects.get(previous)?.repoRoot === parentFolderOf(cwd))
    })
    const answers = await Promise.all(
      unknown.map((cwd) => host.gitCommonDir(cwd).then((common) => ({ asked: true, common }), () => ({ asked: false, common: null }))),
    )
    unknown.forEach((cwd, i) => {
      const { asked, common } = answers[i] ?? { asked: false, common: null }
      const previous = this.#cwdProject.get(cwd)
      if (previous !== undefined && common === null) {
        if (asked) this.#pendingGitCwds.delete(cwd)
        else this.#pendingGitCwds.add(cwd)
        return
      }

      const inferredRoot = projectRootOf(cwd, common === 'unsupported' ? null : common)
      const repoRoot = asked && common === null && inferredRoot === cwd ? parentFolderOf(cwd) : inferredRoot
      let id: ProjectId
      try {
        id = projectId(repoRoot)
      } catch {
        return
      }
      let project = this.#projects.get(id)
      if (project === undefined) {
        project = { id, name: lastSegment(repoRoot), repoRoot, cwds: new Set() }
        this.#projects.set(id, project)
      }
      if (!asked) {
        this.#guessedProject.set(cwd, id)
        return
      }
      if (previous !== undefined) this.#projects.get(previous)?.cwds.delete(cwd)
      this.#pendingGitCwds.delete(cwd)
      this.#guessedProject.delete(cwd)
      project.cwds.add(cwd)
      this.#cwdProject.set(cwd, id)
    })
  }

  /** Applies a confirmed folder mapping without opening the log. */
  #withResolvedProject(entry: ScanIndexEntry): ScanIndexEntry {
    if (entry.rootCwd == null) return entry
    const id = this.#cwdProject.get(entry.rootCwd)
    const project = id === undefined ? undefined : this.#projects.get(id)
    return project === undefined || (project.id === entry.projectId && project.name === entry.projectName)
      ? entry
      : { ...entry, projectId: project.id, projectName: project.name }
  }

  /** @internal True while Git still needs to answer for this run’s folder. */
  _needsGit(entry: ScanIndexEntry): boolean {
    return entry.rootCwd != null &&
      (!this.#cwdProject.has(entry.rootCwd) || this.#pendingGitCwds.has(entry.rootCwd))
  }

  /** @internal The project of a run whose root ran in `cwd`. Call `_resolveCwds` first. */
  _projectOf(cwd: AbsPath | null): Project {
    const id = cwd === null ? UNASSIGNED : (this.#cwdProject.get(cwd) ?? this.#guessedProject.get(cwd) ?? UNASSIGNED)
    let state = this.#projects.get(id)
    if (state === undefined) {
      state = { id: UNASSIGNED, name: 'unassigned', repoRoot: null, cwds: new Set() }
      this.#projects.set(UNASSIGNED, state)
    }
    return {
      id: state.id,
      name: state.name,
      repoRoot: state.repoRoot,
      worktreePaths: [],
      galaxyCenter: { x: 0, y: 0 },
      galaxyRadius: 0,
    }
  }
}

/** Reprice each session's buckets before rolling up the run. */
function repriced(entry: ScanIndexEntry): ScanIndexEntry {
  const sessions = entry.tokensBySession.map((parts) => parts.map(priceCostPart))
  return { ...entry, costEstimate: sumCostEstimates(sessions.map(costEstimateFromParts)), costBreakdown: costBreakdownOf(sessions.flat()) }
}

/** Keep the run visible while its source is unavailable. Its old estimate is stale. */
function pricingRescanPending(entry: ScanIndexEntry): ScanIndexEntry {
  if (entry.pricingRescanPending === true && entry.costEstimate.priceTableVersion === PRICES_VERSION && entry.costBreakdown === undefined) return entry
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- a stale breakdown cannot be displayed
  const { costBreakdown, ...rest } = entry
  return {
    ...rest,
    pricingRescanPending: true,
    costEstimate: {
      kind: 'unmeasured',
      priceTableVersion: PRICES_VERSION,
      why: 'pricing rescan pending to recover per-call usage',
    },
  }
}

/** A `LogFile` rebuilt from an entry's fingerprint when the snapshot's `files` lacks it. */
const logOfFingerprint = (fp: FileFingerprint, entry: Pick<ScanIndexEntry, 'sourceId' | 'runner' | 'rootFilePath' | 'endedAt'>): LogFile => ({
  path: fp.path,
  sourceId: entry.sourceId,
  runner: entry.runner,
  sizeBytes: fp.sizeBytes,
  mtimeMs: fp.mtimeMs,
  byteOffset: fp.byteOffset,
  isSubAgentFile: fp.path !== entry.rootFilePath,
  cwds: [],
  hasUnreadCwd: false,
  metaBytes: 0,
  metaMtimeMs: null,
  metaDigest: null,
  copyDigest: null,
  scanDigest: null,
  malformedLineCount: 0,
  unknownEventCount: 0,
  cachedAt: entry.endedAt,
})

/* ------------------------------------------------------ one source scan -- */

interface Tallies {
  readonly changed: Set<RunId>
  readonly removed: Set<RunId>
  readonly projectsTouched: Set<ProjectId>
  readonly newest: Map<RunId, number>
}

/** What a source's scan has to do: runs to assemble, those to assemble from the start, and logs whose heads to read. */
interface Changes {
  readonly dirty: Set<RunId>
  readonly cold: Set<RunId>
  readonly fresh: AbsPath[]
}

class SourceScan {
  #finding: Promise<Discovery> | null = null
  #comparing: Promise<Changes> | null = null
  #opening: Promise<void> | null = null
  /** Logs counted in `filesDone`, so one opened ahead is not counted again. */
  readonly #counted = new Set<AbsPath>()
  readonly #stats = new Map<AbsPath, FileStat>()
  readonly #heads = new Map<AbsPath, SessionFile>()
  /** Warm runs this scan has planned to resume and not yet resumed: their assemblers stay. */
  readonly #resuming = new Set<RunId>()
  readonly #headCache: HeadCache
  readonly #headFiles: FileAccess
  /** Logs that could not be read in this update, and folders that could not be listed. */
  readonly #unreadable = new Set<AbsPath>()
  #found: ReadonlyMap<AbsPath, Found> = new Map()
  #agyRead: Promise<AgyIndex> | null = null
  /** Every path this scan could not reach, whatever asked for it: any one leaves the source unfinished. */
  readonly #unreached = new Set<AbsPath>()
  #filesTotal: number | null = null
  #bytesDone = 0
  #bytesTotal: number | null = null
  #lastEmit: number | null = null
  #lastEmitFiles = 0

  readonly index: ScanIndex
  readonly files: FileAccess
  readonly host: ScanHost
  readonly source: Source
  readonly options: ScanOptions
  readonly problems: FileProblemReport[] = []
  readonly tallies: Tallies

  constructor(
    index: ScanIndex,
    files: FileAccess,
    host: ScanHost,
    source: Source,
    options: ScanOptions,
    tallies: Tallies,
    headCache: HeadCache,
  ) {
    this.index = index
    this.files = watchedFiles(files, this.#unreached)
    this.host = host
    this.source = source
    this.options = options
    this.tallies = tallies
    this.#headCache = headCache
    this.#headFiles = {
      // `find` asked already about a log the index has never seen, and filed it under that answer.
      // A known log is looked at again: if it is refused by now, its run is held back from a copy.
      stat: (path) => {
        const seen = this.index._files.has(path) ? undefined : this.#stats.get(path)
        return seen === undefined ? this.files.stat(path) : Promise.resolve(seen)
      },
      list: (path) => this.files.list(path),
      readRange: async (path, offset, length) => {
        const bytes = await this.files.readRange(path, offset, length)
        if (offset === 0 && bytes.length > 0 && this.#stats.get(path)?.sizeBytes === bytes.length) {
          this.#headCache.keep(path, bytes)
        }
        return bytes
      },
    }
  }

  get #signal(): AbortSignal | undefined {
    return this.options.signal
  }

  /** Lists the source's logs with their sizes and times. Changes nothing in the index. */
  async find(): Promise<void> {
    await (this.#finding ??= this.#find())
  }

  /** Reads the heads of logs the index has never seen, newest first. Changes nothing in the index. */
  openNew(): Promise<void> {
    return (this.#opening ??= this.#openNew())
  }

  async #openNew(): Promise<void> {
    await this.find()
    const known = this.index._files
    await this.#open([...this.#stats.keys()].filter((path) => !known.has(path)))
  }

  /** Reads the heads of `paths`, newest first, into `#heads`, and counts each log as it is read. */
  #open(paths: readonly AbsPath[]): Promise<void> {
    return forEachInWindow(this.#newestFirst(paths, (path) => path), SCAN_HEAD_IO_CONCURRENCY, async (path) => {
      this.#signal?.throwIfAborted()
      await this.#headOf(path)
      this.#count(path)
    })
  }

  #newestFirst<T>(values: readonly T[], pathOf: (value: T) => AbsPath | undefined): T[] {
    const at = (value: T): number => {
      const path = pathOf(value)
      return (path === undefined ? undefined : this.#stats.get(path)?.mtimeMs) ?? 0
    }
    return [...values].sort((a, b) => at(b) - at(a))
  }

  #count(path: AbsPath): void {
    this.#counted.add(path)
    this.#emit(false)
  }

  /** Lets go of what was read. The update keeps every source's scan until the last one ends. */
  release(): void {
    this.#heads.clear()
    for (const path of this.#stats.keys()) this.#headCache.drop(path)
  }

  async #find(): Promise<Discovery> {
    this.#emit(true)
    const discovery = new Discovery(this.files, this.source, this.problems, this.#signal)
    this.#found = await discovery.run()
    for (const dir of discovery.unlisted) this.#unreadable.add(dir)

    const statResults = await mapInBatches([...this.#found.values()], SCAN_FILE_IO_CONCURRENCY, async (found) => {
      this.#signal?.throwIfAborted()
      try {
        return { found, info: await this.files.stat(found.path), error: null }
      } catch (thrown) {
        if (!(thrown instanceof FileAccessError)) throw thrown
        return { found, info: null, error: thrown }
      }
    })
    for (const { found, info, error } of statResults) {
      if (error !== null) {
        this.#cannotRead(found.path, error.reason)
      } else if (info !== null && !info.isDirectory) {
        this.#stats.set(found.path, info)
      }
    }
    this.#filesTotal = this.#stats.size
    this.#emit(false)
    return discovery
  }

  /** Works out what changed since the last scan, and takes what is gone out of the index. */
  async compare(): Promise<void> {
    await (this.#comparing ??= this.#compare())
  }

  async #compare(): Promise<Changes> {
    await this.find()

    const dirty = new Set<RunId>()
    const cold = new Set<RunId>()
    const fresh: AbsPath[] = []
    const files = this.index._files
    const entries = this.index._entries

    const verify = this.options.verifyCopyContents !== false
    /** Takes a file out of the index; its run goes with its root, or is assembled again without it. */
    const drop = (path: AbsPath, state: FileState): void => {
      files.delete(path)
      if (state.run === null || !entries.has(state.run)) return
      // A root still waiting to be read again takes its run with it too; another copy's root does not.
      if (state.isRoot) this.#removeRunReadFrom(state.run, path)
      else if (state.indexed) {
        dirty.add(state.run)
        cold.add(state.run)
      }
    }

    /* What changed since the last scan. Copy scans also verify matching metadata. */
    for (const [path, info] of this.#stats) {
      const state = files.get(path)
      if (state?.log.runner === 'agy') {
        const moved = await this.#agyMoved(path, state)
        if (moved === 'run') {
          drop(path, state)
          fresh.push(path)
          continue
        }
        if (moved === 'folders' && state.run !== null) {
          dirty.add(state.run)
          cold.add(state.run)
        }
      }
      const sameMetadata = state?.log.mtimeMs === info.mtimeMs && state.log.sizeBytes === info.sizeBytes
      const same = sameMetadata && (!verify || await this.#matchesDigest(path, info.sizeBytes, state.log.scanDigest))
      const run = state?.run ?? null
      const held = run === null ? undefined : entries.get(run)
      const inRun = held !== undefined
      const needsRootFolder = held?.rootFilePath === path && held.rootCwd === undefined
      /* new; placed in a run but never read into it; waiting and changed; or a root whose run lost its entry */
      if (
        state === undefined ||
        (inRun && !state.indexed) ||
        needsRootFolder ||
        (!inRun && !same) ||
        (this.index._lacksEntry(state) && state.refused !== true)
      ) {
        fresh.push(path)
        continue
      }
      if (same || state.run === null) {
        if (same && state.run !== null && await this.#metaChanged(path, state.log, verify)) {
          dirty.add(state.run)
          cold.add(state.run)
        }
        /* Current, or waiting and unchanged: no assembly required. */
        this.#count(path)
        continue
      }
      dirty.add(state.run)
      // Any change can hide a rewrite before the saved complete-line offset. A metadata-only
      // refresh leaves that for the store's digest check, unless the file did not even grow.
      if (verify || info.sizeBytes <= state.log.sizeBytes || state.log.mtimeMs === UNREAD_MTIME || await this.#metaChanged(path, state.log, verify)) cold.add(state.run)
    }

    /* what is gone */
    for (const [path, state] of [...files]) {
      if (state.log.sourceId !== this.source.id) continue
      if (this.#stats.has(path) || this.#unreadable.has(path)) continue
      drop(path, state)
    }
    return { dirty, cold, fresh }
  }

  /** Resolves to false when the scan missed something, so a run or project missing now may still exist. */
  async run(): Promise<boolean> {
    const discovery = await (this.#finding ??= this.#find())
    const { dirty, cold, fresh } = await (this.#comparing ??= this.#compare())
    const files = this.index._files
    const entries = this.index._entries

    /* new files, and files still waiting for a root: read their heads */
    await this.openNew()
    await this.#open(fresh.filter((path) => !this.#heads.has(path)))
    // Filed in the order they were found: of two copies of a run's root, the first is kept.
    for (const path of fresh) {
      this.#signal?.throwIfAborted()
      const head = this.#heads.get(path)
      if (head === undefined) continue
      const run = this.#runOf(path, head)
      const isRoot = head.head.lineage.kind !== 'sub-agent'
      const info = this.#stats.get(path)
      if (info === undefined) continue
      // A sub-agent filed as a run of its own while its parent could not be looked up.
      const held = files.get(path)
      if (held?.isRoot === true && held.run !== null && (held.run !== run || !isRoot)) this.#removeRunReadFrom(held.run, path)
      files.set(path, {
        log: { ...head.file, sizeBytes: info.sizeBytes, mtimeMs: info.mtimeMs, byteOffset: 0 },
        run,
        isRoot,
        indexed: false,
      })
      if (run === null) continue
      dirty.add(run)
      if (isRoot || !this.index._warm.has(run)) cold.add(run)
    }

    /* the plans */
    const pathsByRun = new Map<RunId, { root: AbsPath | null; subs: AbsPath[] }>()
    for (const [path, state] of files) {
      if (state.run === null || !dirty.has(state.run) || state.log.sourceId !== this.source.id) continue
      if (!state.isRoot && !state.indexed && this.#unreadable.has(path)) continue
      let group = pathsByRun.get(state.run)
      if (group === undefined) {
        group = { root: null, subs: [] }
        pathsByRun.set(state.run, group)
      }
      if (state.isRoot && group.root === null) group.root = path
      else group.subs.push(path)
    }
    const plans: Plan[] = []
    for (const run of dirty) {
      const plan = this.#plan(run, cold.has(run), pathsByRun.get(run))
      if (plan !== null) plans.push(plan)
    }

    /* heads and cwds for cold runs, then one batch of git calls */
    for (const plan of plans) {
      if (!plan.cold) continue
      this.#signal?.throwIfAborted()
      plan.heads = await this.#headsOf(plan)
      const [rootPath] = plan.paths
      const root = rootPath === undefined ? undefined : plan.heads?.get(rootPath)
      plan.cwd = root?.head.cwd.kind === 'read' ? root.head.cwd.value : null
    }
    const retry = [...entries.values()].flatMap((entry) =>
      entry.sourceId === this.source.id && this.index._needsGit(entry) && entry.rootCwd != null ? [entry.rootCwd] : [],
    )
    // Older projects may have treated an unsupported path as a confirmed non-repository.
    const recheck = new Set(plans.flatMap(({ run, cwd }) => {
      const held = entries.get(run)
      return held !== undefined && held.rootCwd === undefined && cwd !== null ? [cwd] : []
    }))
    await this.index._resolveCwds(this.host, [...retry, ...plans.flatMap(({ cwd }) => cwd === null ? [] : [cwd])], recheck)
    this.#signal?.throwIfAborted()

    this.#bytesTotal = plans.reduce((n, p) => n + this.#bytesToRead(p), 0)
    this.#emit(true)

    for (const plan of plans) if (!plan.cold) this.#resuming.add(plan.run)
    await forEachInWindow(this.#newestFirst(plans, (plan) => plan.paths[0]), SCAN_RUN_IO_CONCURRENCY, async (plan) => {
      this.#signal?.throwIfAborted()
      try {
        if (plan.cold) await this.#assembleCold(plan)
        else await this.#resume(plan)
      } catch (thrown) {
        this.index._warm.delete(plan.run)
        if (this.#signal?.aborted === true) throw thrown
        const [rootPath] = plan.paths
        if (thrown instanceof FileAccessError) this.#cannotRead(thrown.path, thrown.reason)
        else if (rootPath !== undefined) {
          const state = files.get(rootPath)
          // Refused as it is, unless part of it could not be read: then the next scan tries again.
          if (state !== undefined && this.index._lacksEntry(state) && !plan.paths.some((path) => this.#unreached.has(path))) state.refused = true
          this.#problem(rootPath, { kind: 'assembly-failed', why: reasonOf(thrown) })
        }
        // The run keeps its last entry, which knows nothing of what its files name now.
        if (rootPath !== undefined && entries.has(plan.run)) await this.#holdBack(rootPath)
      }
    })
    await this.#orphanMeta(discovery)
    if (this.#agyRead !== null) {
      const { rows } = await this.#agyRead
      // Summary rows can outlive transcripts or be published before them.
      for (const row of rows.values()) {
        if (row.parentConversationId === '' && row.nestingDepth === 0) continue
        const relative = `brain/${row.conversationId}/.system_generated/logs/transcript_full.jsonl`
        const agy = agyLogPathOf(relative)
        if (agy === null) continue
        const path = joinPath(this.source.rootPath, relative)
        if (this.#stats.has(path)) continue
        // A complete chain can name a pruned run. Only observed access failures or
        // summary evidence that could affect a live run need to hold anything back.
        const root = agyRootOf(rows, agy.session)
        if (root === null || entries.get(runIdOf('agy', root))?.sourceId === this.source.id) this.#unreadable.add(path)
      }
    }
    for (const path of this.#unreadable) await this.#holdBack(path)
    this.#emit(true)
    const pendingGit = [...entries.values()].some((entry) => entry.sourceId === this.source.id && this.index._needsGit(entry))
    // A root can be reachable again at the final stat even though discovery missed its logs.
    if (discovery.unlisted.length > 0 || this.#unreached.size > 0 || pendingGit || this.options.partial === true) return false
    if (this.#agyRead !== null && (await this.#agyRead).unread) return false
    return this.#hasRoot()
  }

  /**
   * True when the source's folder is there now. A missing one reads as a folder of no logs, and
   * so does every folder under a drive or share that went away, whenever in the scan it did.
   * Stored copies stand in for the logs they hold, not for the rest of the folder.
   */
  async #hasRoot(): Promise<boolean> {
    try {
      const root = await this.files.stat(this.source.rootPath)
      return root?.isDirectory === true && root.stored !== true
    } catch {
      return false
    }
  }

  /** Refresh separately from transcript folders so removing a leftover sidecar clears its exclusion. */
  async #orphanMeta(discovery: Discovery): Promise<void> {
    if (this.source.runner !== 'claude_code' && this.source.runner !== 'mixed') return
    const byRun = new Map<RunId, NonNullable<LogFile['orphanMeta']>[number][]>()
    for (const [transcript, run] of discovery.sidecars) {
      if (this.#stats.has(transcript)) continue
      this.#signal?.throwIfAborted()
      const path = claudeMetaPathOf(transcript)
      let meta: NonNullable<LogFile['orphanMeta']>[number] = { path, cwds: [], unread: true }
      try {
        const info = await this.files.stat(path)
        if (info !== null && !info.isDirectory) {
          const bytes = await this.files.readRange(path, 0, info.sizeBytes)
          if (bytes.length === info.sizeBytes) meta = {
            path, ...foldersOfText(new TextDecoder().decode(bytes)),
            sizeBytes: info.sizeBytes, mtimeMs: info.mtimeMs, copyDigest: bytesToHex(sha256(bytes)),
          }
        }
      } catch (thrown) {
        if (!(thrown instanceof FileAccessError)) throw thrown
        this.#problem(path, { kind: 'unreadable', reason: thrown.reason })
      }
      const held = byRun.get(run) ?? []
      held.push(meta)
      byRun.set(run, held)
    }
    for (const state of this.index._files.values()) {
      if (!state.isRoot || state.run === null || state.log.sourceId !== this.source.id || state.log.runner !== 'claude_code') continue
      const orphanMeta = byRun.get(state.run)
      if (orphanMeta !== undefined || state.log.orphanMeta !== undefined) state.log = { ...state.log, orphanMeta: orphanMeta ?? [] }
    }
  }

  #cannotRead(path: AbsPath, reason: FileAccessReason): void {
    this.#unreadable.add(path)
    this.#problem(path, { kind: 'unreadable', reason })
  }

  /**
   * Marks the run that the log or folder at `path` belongs to, so never-copy holds it back until
   * a scan has read `path`: it may name a folder no one has checked. One the index does not hold
   * yet gets a file record with no bytes, which joins no run's entry.
   */
  async #holdBack(path: AbsPath): Promise<void> {
    const files = this.index._files
    const state = files.get(path)
    const relative = path.slice(this.source.rootPath.length).replace(/^[\\/]+/, '').replaceAll('\\', '/')
    const agy = (this.source.runner === 'agy' || this.source.runner === 'mixed') && /^brain(?:\/|$)/.test(relative)
    const run = agy || state === undefined ? await this.#runOfPath(relative) : state.run
    const entry = run === null ? undefined : this.index._entries.get(run)
    const unresolved = agy && (entry?.sourceId !== this.source.id || (state !== undefined && state.run !== run))
    const unread = { hasUnreadCwd: true, ...(unresolved ? { hasUnresolvedAgyLineage: true } : {}) }
    if (state !== undefined) {
      state.log = { ...state.log, ...unread, mtimeMs: UNREAD_MTIME }
      return
    }
    if (entry === undefined && !unresolved) return
    const log = logOfFingerprint({
      path, sizeBytes: this.#stats.get(path)?.sizeBytes ?? 0, mtimeMs: UNREAD_MTIME, byteOffset: 0,
    }, entry ?? { sourceId: this.source.id, runner: 'agy', rootFilePath: path, endedAt: this.options.now })
    files.set(path, { log: { ...log, sourceId: this.source.id, cachedAt: this.options.now, ...unread }, run, isRoot: false, indexed: false })
  }

  /** The run of a log, or of a folder of sub-agent logs, by its path alone; null when the path does not say. */
  async #runOfPath(relative: string): Promise<RunId | null> {
    const conversation = /^brain\/([^/]+)/.exec(relative)?.[1]
    const agy = conversation === undefined ? undefined : agyLogPathOf(`brain/${conversation}/.system_generated/logs/transcript_full.jsonl`)?.session
    if (agy !== undefined && (this.source.runner === 'agy' || this.source.runner === 'mixed')) {
      const { rows } = await this.#agy()
      const session = agyRootOf(rows, agy)
      return session === null ? null : runIdOf('agy', session)
    }
    for (const log of [relative, `${relative}/agent-x.jsonl`, `${relative}/subagents/agent-x.jsonl`]) {
      if (runnerAt(log, this.source.runner) !== 'claude_code') continue
      const at = claudeLogPathOf(log)
      if (at?.kind === 'sub-agent') return runIdOf('claude_code', at.session)
    }
    return null
  }

  /**
   * Whether the meta file beside a Claude Code sub-agent's log is not the one the index read. One
   * it could not read is asked for again each time, and counts as changed once it can be read.
   */
  async #metaChanged(path: AbsPath, log: LogFile, verify: boolean): Promise<boolean> {
    if (log.runner !== 'claude_code' || !log.isSubAgentFile) return false
    const meta = await this.files.stat(claudeMetaPathOf(path)).catch((thrown: unknown) => {
      if (thrown instanceof FileAccessError) return undefined
      throw thrown
    })
    // Reading the run again marks it held back; once it is, there is nothing new to say.
    if (meta === undefined) return log.metaMtimeMs !== UNREAD_MTIME
    const metaBytes = meta !== null && !meta.isDirectory ? meta.sizeBytes : 0
    const metaMtimeMs = metaBytes > 0 ? meta?.mtimeMs ?? null : null
    if (metaBytes !== log.metaBytes || metaMtimeMs !== log.metaMtimeMs) return true
    if (metaBytes === 0) return false
    if (log.metaDigest === null) return this.#canRead(claudeMetaPathOf(path), metaBytes)
    return verify && !await this.#matchesDigest(claudeMetaPathOf(path), metaBytes, log.metaDigest)
  }

  /**
   * What the summaries and `history.jsonl` now say of an indexed `agy` file: it belongs to
   * another run, its folders changed, or neither. New folders are written to the file's
   * record at once, so never-copy sees them even if the run cannot be assembled again.
   *
   * A host rejects for a database it cannot read, but one that is gone or half made gives `[]`. So when the summaries come back
   * empty, a session they used to place keeps its run, its project and the folders it had,
   * and never-copy holds it back until they are read again.
   */
  async #agyMoved(path: AbsPath, state: FileState): Promise<'run' | 'folders' | null> {
    const id = agyLogPathOf(path)?.session
    if (id === undefined) return null
    const agy = await this.#agy()
    const row = agy.rows.get(id) ?? null
    const now = agyFoldersOf(row, agy.history.get(id))
    const { log } = state
    const head = readAgyHead(row, [], id, null, agy.rows)
    const session = agyRunOf({ head })
    const isRoot = head.lineage.kind !== 'sub-agent'
    const samePlace = isRoot === state.isRoot && (session === null ? null : runIdOf('agy', session)) === state.run
    const lost = agy.rows.size === 0 && (!samePlace || log.cwds.some((cwd) => !now.cwds.includes(cwd)))
    if (!samePlace && !lost) return 'run'

    const cwds = lost ? [...new Set([...log.cwds, ...now.cwds])] : now.cwds
    const hasUnreadCwd = lost || now.unread || agy.unread || (agy.rows.size === 0 && log.hasUnreadCwd)
    const sameFolders = log.cwds.length === cwds.length && log.cwds.every((cwd, i) => cwd === cwds[i])
    if (sameFolders && log.hasUnreadCwd === hasUnreadCwd) return null
    const reassemble = !sameFolders && !lost && state.indexed
    // Until the run is assembled again, the next scan reads it.
    state.log = { ...log, cwds, hasUnreadCwd, ...(reassemble ? { mtimeMs: UNREAD_MTIME } : {}) }
    return reassemble ? 'folders' : null
  }

  /** With no summaries to read, a log that is read again keeps the folders `#agyMoved` kept for it, and so its project. */
  async #withHeldFolders(path: AbsPath, head: SessionFile): Promise<SessionFile> {
    const held = this.index._files.get(path)?.log
    if (held === undefined || (await this.#agy()).rows.size > 0) return head
    const cwds = [...new Set([...head.file.cwds, ...held.cwds])]
    const [first] = held.cwds
    return {
      head: first === undefined ? head.head : { ...head.head, cwd: readFact(first) },
      file: { ...head.file, cwds, hasUnreadCwd: head.file.hasUnreadCwd || held.hasUnreadCwd },
    }
  }

  async #canRead(path: AbsPath, size: number): Promise<boolean> {
    try {
      await this.files.readRange(path, 0, size)
      return true
    } catch (thrown) {
      if (thrown instanceof FileAccessError) return false
      throw thrown
    }
  }

  async #matchesDigest(path: AbsPath, size: number, digest: string | null): Promise<boolean> {
    if (digest === null) return false
    const hash = sha256.create()
    try {
      for (let offset = 0; offset < size;) {
        this.#signal?.throwIfAborted()
        const bytes = await this.files.readRange(path, offset, Math.min(size - offset, READ_CHUNK_BYTES))
        if (bytes.length === 0) return false
        hash.update(bytes)
        offset += bytes.length
      }
    } catch (thrown) {
      if (thrown instanceof FileAccessError) return false
      throw thrown
    }
    return bytesToHex(hash.digest()) === digest
  }

  /* ---------------------------------------------------------- planning -- */

  #plan(run: RunId, cold: boolean, group: { root: AbsPath | null; subs: AbsPath[] } | undefined): Plan | null {
    const files = this.index._files
    const entry = this.index._entries.get(run)
    // Another source's copy holds the run, and only that source's scan can read it.
    if (entry !== undefined && entry.sourceId !== this.source.id) return null
    const root = group?.root ?? null
    if (root === null) {
      this.#removeRun(run)
      return null
    }
    const runner = files.get(root)?.log.runner
    if (runner === undefined) return null
    const subs = group?.subs ?? []
    subs.sort()
    const warm = this.index._warm.get(run)
    const paths = [root, ...subs]
    const resumable =
      !cold &&
      warm !== undefined &&
      RESUMABLE.has(runner) &&
      warm.sessions.has(root) &&
      paths.every((p) => warm.sessions.has(p) || this.#heads.has(p))
    return { run, runner, paths, cold: !resumable, heads: null, cwd: null }
  }

  #bytesToRead(plan: Plan): number {
    const files = this.index._files
    let bytes = 0
    for (const path of plan.paths) {
      const size = this.#stats.get(path)?.sizeBytes ?? 0
      const state = files.get(path)
      const warm = this.index._warm.get(plan.run)
      const from = !plan.cold && state !== undefined && warm?.sessions.has(path) === true ? state.log.byteOffset : 0
      bytes += Math.max(0, size - from)
    }
    return bytes
  }

  async #headsOf(plan: Plan): Promise<Map<AbsPath, SessionFile> | null> {
    const heads = new Map<AbsPath, SessionFile>()
    for (const path of plan.paths) {
      const head = this.#heads.get(path) ?? (await this.#headOf(path))
      if (head === null) {
        if (path === plan.paths[0]) return null
        continue
      }
      heads.set(path, head)
    }
    return heads
  }

  async #headOf(path: AbsPath): Promise<SessionFile | null> {
    const cached = this.#heads.get(path)
    if (cached !== undefined) return cached
    const found = this.#found.get(path)
    if (found === undefined || this.#unreadable.has(path)) return null
    let head: SessionFile | null
    try {
      head = await this.#readHead(found)
    } catch (thrown) {
      if (!(thrown instanceof FileAccessError)) throw thrown
      this.#cannotRead(path, thrown.reason)
      return null
    }
    if (head === null) {
      this.#cannotRead(path, 'io')
      return null
    }
    this.#heads.set(path, head)
    return head
  }

  async #readHead(found: Found): Promise<SessionFile | null> {
    const { path } = found
    const now = this.options.now
    const id = this.source.id
    switch (found.runner) {
      case 'claude_code':
        return claudeSessionFile(this.#headFiles, this.source.rootPath, found.relative, id, now)
      case 'codex':
        return codexSessionFile(this.#headFiles, path, id, now)
      case 'agy': {
        const head = await agyHeadOf(this.#headFiles, path, await this.#agy(), id, now)
        return head === null ? null : this.#withHeldFolders(path, head)
      }
    }
  }

  #runOf(path: AbsPath, head: SessionFile): RunId | null {
    const runner = head.file.runner
    switch (runner) {
      case 'claude_code': {
        const at = claudeLogPathOf(this.#found.get(path)?.relative ?? '')
        return at === null ? null : runIdOf(runner, at.session)
      }
      case 'codex': {
        const session = codexRunOf(head)
        return session === null ? null : runIdOf(runner, session)
      }
      case 'agy': {
        const session = agyRunOf(head)
        return session === null ? null : runIdOf(runner, session)
      }
    }
  }

  /** Read once per update, and only when the source holds an `agy` file. */
  #agy(): Promise<AgyIndex> {
    this.#agyRead ??= agyIndexOf(this.files, this.host, this.source.rootPath).then((agy) => {
      if (agy.rowsUnread) this.#problem(joinPath(this.source.rootPath, AGY_SUMMARIES), { kind: 'unreadable', reason: 'io' })
      return agy
    })
    return this.#agyRead
  }

  /* -------------------------------------------------------- assembling -- */

  async #assembleCold(plan: Plan): Promise<void> {
    // With no head for the root there is no project to file the run under: the next scan tries again.
    const heads = plan.heads
    const [rootPath] = plan.paths
    const root = rootPath === undefined ? undefined : heads?.get(rootPath)
    if (heads === null || root === undefined) return
    const project = this.index._projectOf(plan.cwd)
    const assembler = new RunAssembler(root, {
      sourceId: this.source.id,
      sourceLabel: this.source.label,
      project,
      keep: 'summary',
    })
    const sessions = new Map<AbsPath, WarmSession>()
    const logs = new Map<AbsPath, LogFile>()
    for (const path of plan.paths) {
      const head = heads.get(path)
      if (head === undefined) continue
      if (path !== rootPath) {
        if (head.head.lineage.kind !== 'sub-agent') continue
        assembler.addSession(head)
      }
      const fed = await this.#feed(assembler, plan.runner, head.head.sessionId, path, 0, 0)
      sessions.set(path, { session: head.head.sessionId, lines: fed.lines, hash: fed.hash })
      logs.set(path, this.#logAfter(head.file, path, fed, null))
    }
    this.#commit(plan, assembler, sessions, logs)
  }

  async #resume(plan: Plan): Promise<void> {
    const warm = this.index._warm.get(plan.run)
    if (warm === undefined) return
    const files = this.index._files
    const logs = new Map<AbsPath, LogFile>()
    for (const path of plan.paths) {
      const state = files.get(path)
      const info = this.#stats.get(path)
      if (state === undefined || info === undefined) continue
      const known = warm.sessions.get(path)
      if (known !== undefined) {
        if (state.log.mtimeMs === info.mtimeMs && state.log.sizeBytes === info.sizeBytes) continue
        const fed = await this.#feed(warm.assembler, plan.runner, known.session, path, state.log.byteOffset, known.lines, known.hash)
        known.lines = fed.lines
        known.hash = fed.hash
        logs.set(path, this.#logAfter(state.log, path, fed, state.log))
        continue
      }
      const head = this.#heads.get(path)
      if (head?.head.lineage.kind !== 'sub-agent') continue
      warm.assembler.addSession(head)
      const fed = await this.#feed(warm.assembler, plan.runner, head.head.sessionId, path, 0, 0)
      warm.sessions.set(path, { session: head.head.sessionId, lines: fed.lines, hash: fed.hash })
      logs.set(path, this.#logAfter(head.file, path, fed, null))
    }
    this.#resuming.delete(plan.run)
    plan.cwd = this.index._entries.get(plan.run)?.rootCwd ?? null
    this.#commit(plan, warm.assembler, warm.sessions, logs)
  }

  #feed(
    assembler: RunAssembler,
    runner: RunnerKind,
    session: SessionId,
    path: AbsPath,
    from: number,
    lines: number,
    before?: Hash,
  ): Promise<FedFile> {
    const files: Pick<FileAccess, 'readRange'> = {
      readRange: (file, offset, length) => this.#headCache.read(this.files, file, offset, length),
    }
    return feedFile(files, assembler, runner, session, path, from, lines, this.#signal, (bytes) => {
      this.#bytesDone += bytes
      this.#emit(false)
    }, before)
  }

  #logAfter(base: LogFile, path: AbsPath, fed: FedFile, previous: LogFile | null): LogFile {
    const info = this.#stats.get(path)
    const malformed = fed.malformed + (previous?.malformedLineCount ?? 0)
    const unknown = fed.unknown + (previous?.unknownEventCount ?? 0)
    if (fed.malformed > 0) this.#problem(path, { kind: 'malformed-lines', count: malformed })
    if (fed.unknown > 0) this.#problem(path, { kind: 'unknown-events', count: unknown })
    return {
      ...base,
      sizeBytes: info?.sizeBytes ?? base.sizeBytes,
      mtimeMs: info?.mtimeMs ?? base.mtimeMs,
      byteOffset: fed.offset,
      copyDigest: fed.copyDigest,
      scanDigest: fed.scanDigest,
      ...foldersAfter(base, fed),
      malformedLineCount: malformed,
      unknownEventCount: unknown,
      cachedAt: this.options.now,
    }
  }

  /** Writes the run's entry and its files' fingerprints once every file is read. */
  #commit(
    plan: Plan,
    assembler: RunAssembler,
    sessions: Map<AbsPath, WarmSession>,
    logs: ReadonlyMap<AbsPath, LogFile>,
  ): void {
    const files = this.index._files
    const [rootPath] = plan.paths
    for (const [path, log] of logs) {
      const isRoot = path === rootPath
      // A root not marked as indexed is read again by the next scan, and its run with it.
      files.set(path, { log, run: plan.run, isRoot, indexed: sessions.has(path) })
    }
    // A file whose head did not fit the run was left out of it: the next scan reads its head again.
    for (const path of plan.paths) {
      const state = files.get(path)
      if (state !== undefined && !sessions.has(path)) state.indexed = false
    }
    const fingerprints: FileFingerprint[] = []
    for (const path of plan.paths) {
      const log = files.get(path)?.log
      if (log === undefined || !sessions.has(path)) continue
      fingerprints.push({ path, mtimeMs: log.mtimeMs, sizeBytes: log.sizeBytes, byteOffset: log.byteOffset })
    }
    const summary = assembler.summarize(fingerprints)
    const before = this.index._entries.get(plan.run)
    const project = this.index._projectOf(plan.cwd)
    const entry: ScanIndexEntry = {
      ...summary,
      rootCwd: plan.cwd,
      projectId: project.id,
      projectName: project.name,
      filesTouched: summary.filesTouched.slice(0, FILES_TOUCHED_CAP),
    }
    if (before !== undefined) this.tallies.projectsTouched.add(before.projectId)
    this.index._entries.set(plan.run, entry)
    this.tallies.changed.add(plan.run)
    this.tallies.projectsTouched.add(entry.projectId)
    this.tallies.newest.set(plan.run, fingerprints.reduce((n, f) => Math.max(n, f.mtimeMs), 0))
    if (RESUMABLE.has(plan.runner)) {
      this.index._warm.set(plan.run, { assembler, sessions })
      this.#coolDownWarm()
    } else this.index._warm.delete(plan.run)
  }

  /** Keep the warm assembler cache bounded while a large first scan is still running. */
  #coolDownWarm(): void {
    const warm = this.index._warm
    if (warm.size <= WARM_RUNS) return
    const entries = this.index._entries
    let oldest: RunId | null = null
    let oldestAt = Number.POSITIVE_INFINITY
    for (const id of warm.keys()) {
      // Skipping these still leaves one to drop: at most `WARM_RUNS` were warm when they were planned.
      if (this.#resuming.has(id)) continue
      const at = this.tallies.newest.get(id) ?? entries.get(id)?.endedAt ?? 0
      // On ties, discard the later insertion, as the end-of-update stable sort does.
      if (at <= oldestAt) {
        oldest = id
        oldestAt = at
      }
    }
    if (oldest !== null) warm.delete(oldest)
  }

  /** Removes `run` if its entry was read from the root file `path`. Another copy's entry stays. */
  #removeRunReadFrom(run: RunId | null, path: AbsPath): void {
    if (run !== null && this.index._entries.get(run)?.rootFilePath === path) this.#removeRun(run)
  }

  #removeRun(run: RunId): void {
    const entry = this.index._entries.get(run)
    if (entry === undefined) return
    this.index._entries.delete(run)
    this.index._warm.delete(run)
    for (const state of this.index._files.values()) if (state.run === run) state.indexed = false
    this.tallies.removed.add(run)
    this.tallies.projectsTouched.add(entry.projectId)
  }

  /* ------------------------------------------------------- reporting -- */

  #problem(path: AbsPath, problem: FileProblem): void {
    this.problems.push({ sourceId: this.source.id, path, problem })
  }

  #emit(force: boolean): void {
    const onProgress = this.options.onProgress
    if (onProgress === undefined) return
    const clock = this.options.clock
    if (!force) {
      if (clock !== undefined) {
        const t = clock()
        if (this.#lastEmit !== null && t - this.#lastEmit < PROGRESS_EVERY_MS) return
        this.#lastEmit = t
      } else {
        const step = Math.max(1, Math.ceil((this.#filesTotal ?? 100) / 100))
        if (this.#counted.size - this.#lastEmitFiles < step) return
      }
    } else if (clock !== undefined) {
      this.#lastEmit = clock()
    }
    this.#lastEmitFiles = this.#counted.size
    let runs = 0
    for (const e of this.index._entries.values()) if (e.sourceId === this.source.id) runs += 1
    onProgress({
      sourceId: this.source.id,
      filesDone: this.#counted.size,
      filesTotal: this.#filesTotal,
      bytesDone: this.#bytesDone,
      bytesTotal: this.#bytesTotal,
      runsIndexed: runs,
    })
  }
}
