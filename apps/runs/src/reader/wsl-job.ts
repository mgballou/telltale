// The WSL reader's job file and its output lines: the contract between the app, which
// writes the job on the Windows disk and reads the lines, and the reader, which runs
// inside WSL. Both sides import this file, so the shapes cannot drift apart.
//
// One job is one scan of the sources of one distro. The app gives each source in its own
// form (`\\wsl.localhost\<distro>\...` roots, its own ids and labels), so the index the
// reader writes reads in the app exactly as if the app had scanned it.

import type { FileProblemReport, ScanProgress, Source } from 'agent-logs'
import { absPath, runId, sourceId } from 'agent-logs'

export const WSL_JOB_FORMAT = 1

export interface WslJobSource {
  readonly id: string
  readonly label: string
  readonly runner: Source['runner']
  /** In the app's form: `\\wsl.localhost\<distro>\home\...`. */
  readonly rootPath: string
}

export interface WslJob {
  readonly format: typeof WSL_JOB_FORMAT
  readonly mode: 'incremental' | 'full'
  /** The index file the reader keeps: a Windows path (`C:\...`), or a POSIX one in tests. */
  readonly index: string
  readonly sources: readonly WslJobSource[]
  /**
   * Ids of the distro's other saved sources, which this job does not scan. Their runs stay
   * in the index; a source in neither list has left the app, and its runs leave the file.
   */
  readonly keep: readonly string[]
}

/** How the reader exits. The app reads `done` and `cancelled` lines; the code says the rest. */
export const EXIT = { done: 0, failed: 1, usage: 2, busy: 3, cancelled: 4 } as const

/** What the reader prints, one JSON object per line on stdout. */
export type WslLine =
  | { readonly type: 'started'; readonly snapshot: 'loaded' | 'none' | 'unreadable'; readonly runs: number; readonly loadMs: number }
  | { readonly type: 'progress'; readonly progress: ScanProgress }
  /** Every few seconds while nothing else prints, so the app can tell a slow scan from a hung one. */
  | { readonly type: 'alive' }
  | ({ readonly type: 'done' | 'cancelled' } & WslDone)
  | { readonly type: 'failed'; readonly why: string }
  | { readonly type: 'busy'; readonly pid: number }

export interface WslDone {
  readonly runs: number
  readonly files: number
  readonly changedRuns: number
  readonly removedRuns: number
  /** The first `PROBLEMS_SENT` problems, paths in the app's form. */
  readonly problems: readonly FileProblemReport[]
  readonly problemCount: number
  readonly bytesRead: number
  readonly filesRead: number
  readonly gitCalls: number
  readonly loadMs: number
  readonly scanMs: number
  readonly saveMs: number
  readonly indexBytes: number
}

export const PROBLEMS_SENT = 100

/** The window's refusal when it has no WSL reader to run (not Windows, or a test). */
export const NO_WSL_READER = 'This window has no WSL reader'

const RUNNERS: readonly Source['runner'][] = ['claude_code', 'codex', 'agy', 'mixed']

type Loose = Readonly<Record<string, unknown>>
const isObject = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0

/** The job in `value`, or the reason it is not one. */
export function jobOf(value: unknown): { ok: true; job: WslJob } | { ok: false; why: string } {
  if (!isObject(value)) return { ok: false, why: 'the job is not an object' }
  if (value['format'] !== WSL_JOB_FORMAT) return { ok: false, why: `the job's format is not ${String(WSL_JOB_FORMAT)}` }
  const mode = value['mode']
  if (mode !== 'incremental' && mode !== 'full') return { ok: false, why: 'the job has no mode' }
  const index = value['index']
  if (!isText(index)) return { ok: false, why: 'the job names no index file' }
  const raw = value['sources']
  if (!Array.isArray(raw)) return { ok: false, why: 'the job has no sources' }
  const items: readonly unknown[] = raw
  const sources: WslJobSource[] = []
  for (const s of items) {
    if (!isObject(s)) return { ok: false, why: 'a source is not an object' }
    const { id, label, runner, rootPath } = s
    const kind = RUNNERS.find((r) => r === runner)
    if (!isText(id) || typeof label !== 'string' || kind === undefined || !isText(rootPath)) {
      return { ok: false, why: 'a source lacks its id, label, runner or root' }
    }
    sources.push({ id, label, runner: kind, rootPath })
  }
  const rawKeep = value['keep'] ?? []
  if (!Array.isArray(rawKeep)) return { ok: false, why: 'the job\'s keep list is not a list' }
  const keepItems: readonly unknown[] = rawKeep
  const keep: string[] = []
  for (const k of keepItems) {
    if (!isText(k)) return { ok: false, why: 'the job\'s keep list holds something not an id' }
    keep.push(k)
  }
  return { ok: true, job: { format: WSL_JOB_FORMAT, mode, index, sources, keep } }
}

/** A job source as the package's `Source`; the scan fills in the counts. */
export function sourceOfJob(s: WslJobSource): Source {
  return {
    id: sourceId(s.id),
    label: s.label,
    runner: s.runner,
    rootPath: absPath(s.rootPath),
    fileCount: 0,
    totalBytes: 0,
    minStartedAt: null,
    maxEndedAt: null,
    lastScannedAt: null,
    malformedLineCount: 0,
    unreadableFileCount: 0,
    unknownEventCount: 0,
    hasRecoveredHistory: false,
    status: 'ok',
    hasPlanWindow: false,
  }
}

const count = (v: Loose, key: string): number => {
  const n = v[key]
  return typeof n === 'number' && Number.isFinite(n) ? n : 0
}
const orNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

function progressOf(v: unknown): ScanProgress | null {
  if (!isObject(v) || !isText(v['sourceId'])) return null
  return {
    sourceId: sourceId(v['sourceId']),
    filesDone: count(v, 'filesDone'),
    filesTotal: orNull(v['filesTotal']),
    bytesDone: count(v, 'bytesDone'),
    bytesTotal: orNull(v['bytesTotal']),
    runsIndexed: count(v, 'runsIndexed'),
  }
}

/** A problem as the reader printed it; its path and source are checked, the problem is the reader's own. */
function problemOf(v: unknown): FileProblemReport | null {
  if (!isObject(v) || !isText(v['sourceId']) || !isText(v['path']) || !isObject(v['problem'])) return null
  const p = v['problem']
  const reasons = ['not-found', 'permission-denied', 'not-a-file', 'not-a-directory', 'io'] as const
  let problem: FileProblemReport['problem']
  switch (p['kind']) {
    case 'unreadable':
      problem = { kind: 'unreadable', reason: reasons.find((r) => r === p['reason']) ?? 'io' }
      break
    case 'malformed-lines':
    case 'unknown-events':
      problem = { kind: p['kind'], count: count(p, 'count') }
      break
    case 'no-root':
      problem = { kind: 'no-root', runId: isText(p['runId']) ? runId(p['runId']) : null }
      break
    case 'assembly-failed':
      problem = { kind: 'assembly-failed', why: typeof p['why'] === 'string' ? p['why'] : '' }
      break
    default:
      return null
  }
  return { sourceId: sourceId(v['sourceId']), path: absPath(v['path']), problem }
}

/** One stdout line as a `WslLine`, or null for anything else (a stray log line). */
export function lineOf(text: string): WslLine | null {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    return null
  }
  if (!isObject(v)) return null
  const type = v['type']
  switch (type) {
    case 'started': {
      const snapshot = v['snapshot'] === 'loaded' || v['snapshot'] === 'unreadable' ? v['snapshot'] : 'none'
      return { type, snapshot, runs: count(v, 'runs'), loadMs: count(v, 'loadMs') }
    }
    case 'progress': {
      const progress = progressOf(v['progress'])
      return progress === null ? null : { type, progress }
    }
    case 'alive':
      return { type }
    case 'done':
    case 'cancelled': {
      const raw: unknown = v['problems']
      const problems = Array.isArray(raw) ? raw.flatMap((p: unknown) => [problemOf(p)].flatMap((x) => (x === null ? [] : [x]))) : []
      return {
        type,
        runs: count(v, 'runs'),
        files: count(v, 'files'),
        changedRuns: count(v, 'changedRuns'),
        removedRuns: count(v, 'removedRuns'),
        problems,
        problemCount: count(v, 'problemCount'),
        bytesRead: count(v, 'bytesRead'),
        filesRead: count(v, 'filesRead'),
        gitCalls: count(v, 'gitCalls'),
        loadMs: count(v, 'loadMs'),
        scanMs: count(v, 'scanMs'),
        saveMs: count(v, 'saveMs'),
        indexBytes: count(v, 'indexBytes'),
      }
    }
    case 'failed':
      return { type, why: typeof v['why'] === 'string' ? v['why'] : '' }
    case 'busy':
      return { type, pid: count(v, 'pid') }
    default:
      return null
  }
}
