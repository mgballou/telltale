// The WSL reader's core (the reader for WSL logs runs inside
// WSL). It reads the logs where they live, on the Linux disk, runs git directly, and
// keeps its index as a file on the Windows disk, where the app can always read it.
// Reading the same logs from Windows over `\\wsl.localhost` took the app 603 s on 2 Dec;
// Node inside WSL took 69 s.
//
// The app names each source in its own form. A `FileAccess` that maps those paths to
// Linux ones sits under the scan, so every path in the index is the app's, and the app
// takes the index in whole with `ScanIndex.adoptSources`.

import { execFile } from 'node:child_process'
import { lstat, realpath, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { AbsPath, AgySummaryRow, FileAccess, FileProblemReport, ScanHost, ScanIndexSnapshot, ScanProgress } from 'agent-logs'
import { absPath, FileAccessError, instant, ScanIndex, scanIndexSnapshotOf, sourceId } from 'agent-logs'
import { AGY_SUMMARIES_FILE, readAgySummaries } from 'agent-logs/node'

import type { WslDone, WslJob, WslLine } from '../src/reader/wsl-job'
import { PROBLEMS_SENT, sourceOfJob } from '../src/reader/wsl-job'

/** `\\wsl.localhost\<distro>\a\b` or `//wsl$/<distro>/a/b` as `/a/b`; a POSIX path as it is; else null. */
export function linuxPathOf(path: string): string | null {
  if (path.startsWith('/') && !path.startsWith('//')) return path
  const share = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/][^\\/]+(.*)$/i.exec(path)
  if (share === null) return null
  const rest = (share[1] ?? '').replaceAll('\\', '/')
  return rest === '' ? '/' : rest
}

function linux(path: AbsPath): string {
  const mapped = linuxPathOf(path)
  if (mapped === null) throw FileAccessError.of('not-found', path, 'not a path inside WSL')
  return mapped
}

/** A thrown error with the app's path in place of the Linux one, so problems name the app's paths. */
function inAppForm(thrown: unknown, path: AbsPath): unknown {
  return thrown instanceof FileAccessError ? FileAccessError.of(thrown.reason, path, thrown.message) : thrown
}

/** `files` reached through the app's paths; counts what it reads. */
export function appFormAccess(files: FileAccess): FileAccess & { readonly counts: { reads: number; bytes: number; paths: Set<string> } } {
  const counts = { reads: 0, bytes: 0, paths: new Set<string>() }
  return {
    counts,
    async stat(path) {
      try {
        return await files.stat(absPath(linux(path)))
      } catch (thrown) {
        throw inAppForm(thrown, path)
      }
    },
    async list(dir) {
      try {
        return await files.list(absPath(linux(dir)))
      } catch (thrown) {
        throw inAppForm(thrown, dir)
      }
    },
    async readRange(path, offset, length) {
      try {
        const bytes = await files.readRange(absPath(linux(path)), offset, length)
        counts.reads += 1
        counts.bytes += bytes.length
        counts.paths.add(path)
        return bytes
      } catch (thrown) {
        throw inAppForm(thrown, path)
      }
    },
  }
}

/** At most this many `git` at once. Sixteen matched the app's batch loop. */
const GIT_AT_ONCE = 16

const NO_REPOSITORY = 'fatal: not a git repository (or any of the parent directories): .git'
const AT_FILESYSTEM_BOUNDARY = /^fatal: not a git repository \(or any parent up to mount point [^\n]+\)\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.$/

function ioCode(thrown: unknown): unknown {
  return thrown instanceof Error && 'code' in thrown ? thrown.code : null
}

async function hasGitMarker(dir: string): Promise<boolean> {
  try {
    await lstat(join(dir, '.git'))
    return true
  } catch (thrown) {
    if (ioCode(thrown) === 'ENOENT') return false
    throw thrown
  }
}

/** Git can also silently skip an inner repository and return the outer one. */
async function reportedCommonDir(dir: string, output: string): Promise<AbsPath> {
  const firstLine = output.indexOf('\n')
  const bare = output.slice(0, firstLine)
  // Git omits --show-cdup in bare repositories and inside the Git directory.
  const hasCdup = bare === 'false' && output[firstLine + 1] !== '/'
  const newline = hasCdup ? output.indexOf('\n', firstLine + 1) : firstLine
  const relativeRoot = hasCdup ? output.slice(firstLine + 1, newline) : ''
  const common = output.slice(newline + 1).replace(/\n$/, '')
  if (newline < 0 || (bare !== 'true' && bare !== 'false') || !/^(?:\.\.\/)*$/.test(relativeRoot) || !common.startsWith('/')) {
    throw new Error('Git returned an invalid common directory')
  }
  if (relativeRoot !== '') {
    let current = await realpath(dir)
    for (let i = 0; i < relativeRoot.length; i += '../'.length) {
      if (await hasGitMarker(current)) throw new Error('Git skipped a nested .git marker')
      current = dirname(current)
    }
  }
  return absPath(common)
}

/** Verify Git's no-repository answer. Discovery can silently skip inaccessible metadata. */
async function noRepository(dir: string, code: number, diagnostic: string): Promise<boolean> {
  let device: number
  try {
    // The trailing dot requires permission to enter `dir`.
    device = (await stat(`${dir}/.`)).dev
  } catch (thrown) {
    // Deleted worktrees are common. A folder on an unmounted drive looks the same.
    if (ioCode(thrown) === 'ENOENT' || ioCode(thrown) === 'ENOTDIR') return true
    throw thrown
  }
  const boundary = AT_FILESYSTEM_BOUNDARY.test(diagnostic)
  if (code !== 128 || (diagnostic !== NO_REPOSITORY && !boundary)) return false
  let current = await realpath(dir)
  for (;;) {
    if (await hasGitMarker(current)) return false
    const parent = dirname(current)
    if (parent === current || (boundary && (await stat(parent)).dev !== device)) return true
    current = parent
  }
}

/** git and the agy database, run directly inside the distro. */
export function wslHost(): ScanHost & { readonly calls: () => number } {
  let calls = 0
  let running = 0
  const waiting: (() => void)[] = []
  const slot = async (): Promise<void> => {
    if (running < GIT_AT_ONCE) {
      running += 1
      return
    }
    await new Promise<void>((resolve) => waiting.push(resolve))
  }
  const release = (): void => {
    const next = waiting.shift()
    if (next === undefined) running -= 1
    else next()
  }
  return {
    calls: () => calls,
    async gitCommonDir(cwd: AbsPath): Promise<AbsPath | null> {
      const dir = linuxPathOf(cwd)
      if (dir === null) return null
      await slot()
      calls += 1
      try {
        return await new Promise((resolve, reject) => {
          execFile(
            'git',
            ['-C', dir, 'rev-parse', '--is-bare-repository', '--show-cdup', '--path-format=absolute', '--git-common-dir'],
            { timeout: 10_000, env: { ...process.env, LC_ALL: 'C' } },
            (error, stdout, stderr) => {
              if (error === null) reportedCommonDir(dir, stdout).then(resolve, reject)
              // With no git installed there is no answer to wait for.
              else if (error.code === 'ENOENT') resolve(null)
              else if (typeof error.code === 'number') {
                const diagnostic = stderr.trim()
                noRepository(dir, error.code, diagnostic).then((absent) => {
                  if (absent) resolve(null)
                  else reject(new Error(`git did not answer: ${diagnostic || error.message}`))
                }, reject)
              } else reject(new Error(`git did not answer: ${error.message}`))
            },
          )
        })
      } finally {
        release()
      }
    },
    async agySummaries(root: AbsPath): Promise<readonly AgySummaryRow[]> {
      const dir = linuxPathOf(root)
      if (dir === null) return []
      const path = join(dir, AGY_SUMMARIES_FILE)
      const read = readAgySummaries(path)
      if (read.kind === 'read') return read.rows
      const missing = await stat(path).then(() => false, (thrown: unknown) => thrown instanceof Error && 'code' in thrown && thrown.code === 'ENOENT')
      if (missing) return []
      throw new Error(read.why)
    },
  }
}

/** The index file, as bytes: what the reader keeps between runs. */
export interface IndexStore {
  read(): Promise<Uint8Array | null>
  /** Replaces the file whole: a reader that dies mid-write leaves the old one. */
  write(bytes: Uint8Array): Promise<void>
}

export interface ReaderDeps {
  readonly files: FileAccess
  readonly host: ScanHost & { readonly calls?: () => number }
  readonly store: IndexStore
  readonly print: (line: WslLine) => void
  readonly clock: () => number
  readonly now: () => number
  readonly signal?: AbortSignal
  /** How often to print `alive` while nothing else prints. */
  readonly aliveMs?: number
}

function snapshotOf(bytes: Uint8Array): ScanIndexSnapshot | null {
  try {
    return scanIndexSnapshotOf(JSON.parse(new TextDecoder().decode(bytes)))
  } catch {
    return null
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false
  return true
}

/** One scan: load the index, bring the job's sources up to date, save it. Never throws. */
export async function runJob(job: WslJob, deps: ReaderDeps): Promise<'done' | 'cancelled' | 'failed'> {
  const { clock, print } = deps
  let lastPrint = clock()
  const say = (line: WslLine): void => {
    lastPrint = clock()
    print(line)
  }
  const aliveMs = deps.aliveMs ?? 5000
  const alive = setInterval(() => {
    if (clock() - lastPrint >= aliveMs) say({ type: 'alive' })
  }, Math.max(10, Math.floor(aliveMs / 2)))

  try {
    const t0 = clock()
    let bytes: Uint8Array | null
    try {
      bytes = await deps.store.read()
    } catch {
      bytes = null
    }
    const snapshot = bytes === null || bytes.length === 0 ? null : snapshotOf(bytes)
    const index = ScanIndex.fromSnapshot(snapshot)
    const loadMs = clock() - t0
    say({
      type: 'started',
      snapshot: bytes === null || bytes.length === 0 ? 'none' : snapshot === null ? 'unreadable' : 'loaded',
      runs: index.entries().length,
      loadMs: Math.round(loadMs),
    })

    const files = appFormAccess(deps.files)
    const sources = job.sources.map(sourceOfJob)
    // A source this job neither scans nor keeps has left the app: its runs leave the file.
    // A scan of one source keeps the distro's others, so the next scan of all reads nothing new.
    const named = new Set([...sources.map((s) => String(s.id)), ...job.keep])
    for (const id of index.sourceSummaries().keys()) if (!named.has(id)) index.removeSource(id)
    index.expectSources([...sources.map((s) => s.id), ...job.keep.map(sourceId)])

    let lastProgress = Number.NEGATIVE_INFINITY
    const t1 = clock()
    let outcome: 'done' | 'cancelled' = 'done'
    let changedRuns = 0
    let removedRuns = 0
    let problems: readonly FileProblemReport[] = []
    try {
      const update = await index.update(files, deps.host, sources, {
        now: instant(deps.now()),
        mode: job.mode,
        verifyCopyContents: false,
        clock,
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        onProgress: (progress: ScanProgress) => {
          const done = progress.filesTotal !== null && progress.filesDone === progress.filesTotal
          if (!done && clock() - lastProgress < 100) return
          lastProgress = clock()
          say({ type: 'progress', progress })
        },
      })
      changedRuns = update.changedRunIds.length
      removedRuns = update.removedRunIds.length
      problems = update.problems
    } catch (thrown) {
      if (deps.signal?.aborted !== true) throw thrown
      outcome = 'cancelled'
    }
    const scanMs = clock() - t1

    // A cancelled scan keeps what it finished, as the app's own does.
    const t2 = clock()
    // Files in path order: a loaded index lists them in another order than a scan does,
    // and the same index should give the same bytes.
    const written = index.snapshot()
    const text = new TextEncoder().encode(
      JSON.stringify({ ...written, files: [...written.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) }),
    )
    // An index that came out the same as the file is not written again (about 80 ms on 5 MB).
    if (bytes === null || !sameBytes(bytes, text)) await deps.store.write(text)
    const saveMs = clock() - t2

    const done: WslDone = {
      runs: index.entries().length,
      files: written.files.length,
      changedRuns,
      removedRuns,
      problems: problems.slice(0, PROBLEMS_SENT),
      problemCount: problems.length,
      bytesRead: files.counts.bytes,
      filesRead: files.counts.paths.size,
      gitCalls: deps.host.calls?.() ?? 0,
      loadMs: Math.round(loadMs),
      scanMs: Math.round(scanMs),
      saveMs: Math.round(saveMs),
      indexBytes: text.length,
    }
    say({ type: outcome, ...done })
    return outcome
  } catch (thrown) {
    say({ type: 'failed', why: thrown instanceof Error ? thrown.message : String(thrown) })
    return 'failed'
  } finally {
    clearInterval(alive)
  }
}
