/**
 * The storage folder: copies log files into it, says which stored copies a never-copy pattern
 * matches, and deletes them. Every path goes through `guard.ts`.
 *
 * - A file is listed in the manifest before its first byte is written, so a delete can reach
 *   anything a stopped or crashed copy left behind.
 * - A run is verified in full before any replacement lands. Each file is written as `<name>.partial` and renamed when whole, so a half copy is never read
 *   or counted.
 * - A copy takes the bytes the index has read, and no more: a line written since the last scan
 *   has not been checked against the never-copy patterns.
 * - Copies and deletes run one at a time.
 *
 * Pure: the disk comes in as a `StorageDisk`, the logs as a `FileAccess`, the clock as an
 * option.
 */

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

import { claudeMetaPathOf } from '../claude-head.js'
import { CoreError } from '../errors.js'
import type { DirEntry, FileAccess, FileStat } from '../file-access.js'
import type { AbsPath, Instant, RunId } from '../primitives.js'
import type { ScanIndexSnapshot } from '../scan-index.js'
import type { StorageDisk } from './disk.js'
import { guardedPath, removeStoredFile, StorageGuardError, storedParts } from './guard.js'
import type { StoredCopy } from './manifest.js'
import { decodeManifest, encodeManifest, MANIFEST_NAME, PARTIAL } from './manifest.js'
import { neverCopyMatcher } from './patterns.js'
import type { CopyFile, CopyPlan, CopyTally } from './plan.js'
import { runsOf } from './plan.js'

/** The storage folder is full, unwritable, or holds a list this cannot read. */
export class StorageError extends CoreError {
  readonly kind = 'storage-failed'

  constructor(why: string) {
    super(why)
    this.name = 'StorageError'
  }
}

export const COPY_CHUNK_BYTES = 4 * 1024 * 1024
/** `copy-progress` comes at most ten times a second. */
export const COPY_PROGRESS_MS = 100

export interface CopyProgress {
  readonly kind: 'copy-progress'
  readonly bytesDone: number
  readonly bytesTotal: number
}

export interface CopyOptions {
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: CopyProgress) => void
  /** A monotonic clock in milliseconds. With it, progress is paced; without it, one event a file. */
  readonly clock?: () => number
  readonly wait?: (ms: number) => Promise<void>
  readonly chunkBytes?: number
}

export interface SkippedFile {
  readonly original: AbsPath
  /** `gone`: pruned since the scan. `changed`: could not verify the scan's bytes. */
  readonly why: 'gone' | 'changed' | 'unreadable'
}

export interface CopyResult {
  readonly copiedFiles: number
  readonly copiedBytes: number
  readonly skipped: readonly SkippedFile[]
}

export interface MatchedCopies extends CopyTally {
  /** What to pass to `remove`: the matched copies, with any half-written one. */
  readonly stored: readonly string[]
}

interface Job {
  readonly row: StoredCopy & { readonly copyDigest: string }
  readonly sourceSizeBytes: number
  /** The row as it was, when a whole copy is being replaced. */
  readonly previous: StoredCopy | null
}

/** A Claude Code sub-agent's transcript, which has a meta file beside it. */
const SUB_AGENT = /[\\/]subagents[\\/]agent-[^\\/]+\.jsonl$/

const keyOf = (path: string): string => path.replaceAll('\\', '/')

const reasonOf = (thrown: unknown): string => (thrown instanceof Error ? thrown.message : String(thrown))

/** A step that writes the storage folder: its failure is a `StorageError`, a refusal stays one. */
async function writing<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step()
  } catch (thrown) {
    if (thrown instanceof StorageGuardError) throw thrown
    throw new StorageError(`The storage folder could not be written: ${reasonOf(thrown)}`)
  }
}

export class CopyStore {
  readonly #disk: StorageDisk
  readonly #root: AbsPath
  /** By original path. */
  readonly #rows = new Map<string, StoredCopy>()
  /** Folders of the originals, rebuilt after a change. */
  #folders: ReadonlyMap<string, ReadonlyMap<string, boolean>> | null = null
  #last: Promise<unknown> = Promise.resolve()

  private constructor(disk: StorageDisk, root: AbsPath) {
    this.#disk = disk
    this.#root = root
  }

  /**
   * Reads the folder's list and checks each copy against the disk. A list this cannot read
   * rejects with `StorageError`, and nothing is touched.
   */
  static async open(disk: StorageDisk, root: AbsPath): Promise<CopyStore> {
    const store = new CopyStore(disk, root)
    const list = await guardedPath(disk, root, MANIFEST_NAME)
    if (list.entry === null) return store
    const rows = decodeManifest(await disk.readRange(list.path, 0, list.entry.sizeBytes))
    if (rows === null) throw new StorageError(`The storage folder's ${MANIFEST_NAME} could not be read.`)
    for (const row of rows) storedParts(row.stored)
    for (const row of rows) {
      const found = await guardedPath(disk, root, row.stored).catch(() => null)
      // A rename is whole or not at all, but a replacement is not committed until its new
      // manifest row is saved. Keep an interrupted replacement incomplete on reopen.
      const complete = row.complete && found?.entry?.kind === 'file' && found.entry.sizeBytes === row.sizeBytes
      store.#rows.set(keyOf(row.original), { ...row, complete })
    }
    return store
  }

  /** Every file listed, whole or not. */
  copies(): readonly StoredCopy[] {
    return [...this.#rows.values()]
  }

  /** `StoragePolicy.storedCopyBytes`: the bytes of the whole copies. */
  get storedCopyBytes(): number {
    let bytes = 0
    for (const row of this.#rows.values()) if (row.complete) bytes += row.sizeBytes
    return bytes
  }

  /* ------------------------------------------------------------ reading -- */

  /** The whole copy of `original`, or `null`. */
  copyOf(original: AbsPath): StoredCopy | null {
    const row = this.#rows.get(keyOf(original))
    return row?.complete === true ? row : null
  }

  /** What the copies' originals held in `dir`, or `null` when none was under it. */
  entriesIn(dir: AbsPath): readonly DirEntry[] | null {
    this.#folders ??= this.#foldersOf()
    const found = this.#folders.get(keyOf(dir).replace(/\/+$/, ''))
    return found === undefined ? null : [...found].map(([name, isDirectory]) => ({ name, isDirectory }))
  }

  statCopyOf(original: AbsPath): FileStat | null {
    const row = this.copyOf(original)
    return row === null ? null : { sizeBytes: row.sizeBytes, mtimeMs: row.mtimeMs, isDirectory: false }
  }

  async readCopy(copy: StoredCopy, offset: number, length: number): Promise<Uint8Array> {
    const found = await guardedPath(this.#disk, this.#root, copy.stored)
    return this.#disk.readRange(found.path, offset, length)
  }

  #foldersOf(): ReadonlyMap<string, ReadonlyMap<string, boolean>> {
    const folders = new Map<string, Map<string, boolean>>()
    for (const row of this.#rows.values()) {
      if (!row.complete) continue
      const parts = keyOf(row.original).split('/')
      for (let i = parts.length - 1; i > 0; i -= 1) {
        const dir = parts.slice(0, i).join('/')
        const name = parts[i] ?? ''
        const held = folders.get(dir) ?? new Map<string, boolean>()
        folders.set(dir, held)
        held.set(name, i < parts.length - 1)
      }
    }
    return folders
  }

  /* ------------------------------------------------------------ copying -- */

  /**
   * Copies what the plan names and the folder lacks or holds an older version of. A file that
   * cannot be read is reported and passed over; a write that fails rejects with `StorageError`.
   */
  copy(files: FileAccess, plan: CopyPlan, options: CopyOptions = {}): Promise<CopyResult> {
    return this.#serial(() => this.#copy(files, plan, options))
  }

  async #copy(files: FileAccess, plan: CopyPlan, options: CopyOptions): Promise<CopyResult> {
    const skipped: SkippedFile[] = []
    const { jobs, changed } = await this.#jobs(files, plan, skipped, options.signal)
    // Listed before written.
    for (const job of jobs) this.#set(job.row)
    await this.#save()

    const bytesTotal = jobs.reduce((n, j) => n + j.row.sizeBytes, 0)
    const progress = this.#progress(bytesTotal, options)
    progress.start()
    let copiedFiles = 0
    let copiedBytes = 0
    let done = 0
    const landed = new Set<string>()
    const groups = new Map<string, Job[]>()
    for (const job of jobs) {
      const key = job.row.runId ?? job.row.original
      const group = groups.get(key) ?? []
      group.push(job)
      groups.set(key, group)
    }
    try {
      for (const [key, group] of groups) {
        const staged = new Map<Job, AbsPath>()
        try {
          for (const job of group) {
            options.signal?.throwIfAborted()
            const why = changed.has(key) ? 'changed' : await this.#stage(files, job, options, (bytes) => {
              progress.at(done + bytes)
            }, staged)
            done += job.row.sizeBytes
            if (why !== null) skipped.push({ original: job.row.original, why })
            if (why === 'changed') changed.add(key)
            if (options.clock === undefined) progress.at(done)
          }
          for (const [job, temp] of staged) {
            if (changed.has(key)) {
              skipped.push({ original: job.row.original, why: 'changed' })
              continue
            }
            options.signal?.throwIfAborted()
            await writing(async () => {
              const final = await guardedPath(this.#disk, this.#root, job.row.stored)
              await this.#disk.rename(temp, final.path)
            })
            staged.delete(job)
            landed.add(keyOf(job.row.original))
            this.#set({ ...job.row, complete: true })
            copiedFiles += 1
            copiedBytes += job.row.sizeBytes
          }
        } finally {
          for (const temp of staged.values()) await this.#disk.removeFile(temp).catch(() => undefined)
        }
      }
    } finally {
      // A new file that never landed leaves the list; a replacement stays listed as incomplete.
      for (const job of jobs) {
        if (job.previous !== null && !landed.has(keyOf(job.row.original))) {
          this.#set(job.previous)
          continue
        }
        if (job.previous !== null || this.copyOf(job.row.original) !== null) continue
        // Anything already at its name stays listed, so a delete can still reach it.
        const found = await guardedPath(this.#disk, this.#root, job.row.stored).catch(() => null)
        if (found !== null && found.entry === null) this.#delete(job.row.original)
      }
      await this.#save()
    }
    await progress.end()
    return { copiedFiles, copiedBytes, skipped }
  }

  /** The files to write: those missing or whose committed version differs from the plan. */
  async #jobs(files: FileAccess, plan: CopyPlan, skipped: SkippedFile[], signal: AbortSignal | undefined): Promise<{ jobs: Job[]; changed: Set<string> }> {
    const changed = new Set<string>()
    const taken = new Map([...this.#rows.values()].map((r) => [r.stored.toLowerCase(), keyOf(r.original)]))
    /** Two originals that differ only by case would share one file on a Windows disk. */
    const place = (original: AbsPath, wanted: string): string => {
      const held = this.#rows.get(keyOf(original))
      if (held !== undefined) return held.stored
      let stored = wanted
      for (let n = 2; (taken.get(stored.toLowerCase()) ?? keyOf(original)) !== keyOf(original); n += 1) {
        stored = wanted.replace(/(\.meta\.json|\.[^./]*)?$/, (ext) => `~${String(n)}${ext}`)
      }
      taken.set(stored.toLowerCase(), keyOf(original))
      return stored
    }

    const jobs: Job[] = []
    const consider = async (file: CopyFile, original: AbsPath, stored: string, indexed: { readonly sizeBytes: number; readonly sourceSizeBytes?: number; readonly mtimeMs: Instant | null; readonly copyDigest: string | null }): Promise<void> => {
      signal?.throwIfAborted()
      const held = this.#rows.get(keyOf(original))
      // Folders only add up: a copy still holds what it held when the index knew more.
      const cwds = [...new Set([...(held?.cwds ?? []), ...file.cwds])]
      const about = { original, sourceId: file.sourceId, runner: file.runner, runId: file.runId ?? held?.runId ?? null, cwds }
      if (indexed.copyDigest === null) {
        changed.add(about.runId ?? original)
        skipped.push({ original, why: 'changed' })
        return
      }
      if (held?.complete === true && held.sizeBytes === indexed.sizeBytes &&
          held.mtimeMs === indexed.mtimeMs && held.copyDigest === indexed.copyDigest) {
        this.#set({ ...held, ...about })
        return
      }
      let info: FileStat | null
      try {
        info = await files.stat(original)
      } catch {
        skipped.push({ original, why: 'unreadable' })
        return
      }
      if (info === null || info.isDirectory) {
        skipped.push({ original, why: 'gone' })
        return
      }
      const sourceSizeBytes = indexed.sourceSizeBytes ?? indexed.sizeBytes
      if (info.sizeBytes !== sourceSizeBytes || (indexed.mtimeMs !== null && info.mtimeMs !== indexed.mtimeMs)) {
        changed.add(about.runId ?? original)
        skipped.push({ original, why: 'changed' })
        return
      }
      jobs.push({
        row: {
          ...about, stored: place(original, stored), sizeBytes: indexed.sizeBytes,
          mtimeMs: indexed.mtimeMs ?? info.mtimeMs, copyDigest: indexed.copyDigest, complete: false,
        },
        sourceSizeBytes,
        previous: held?.complete === true ? held : null,
      })
    }

    for (const file of plan.files) {
      await consider(file, file.original, file.stored, file)
      if (file.runner === 'claude_code' && SUB_AGENT.test(file.original)) {
        const meta = claudeMetaPathOf(file.original)
        if (file.metaBytes > 0) await consider(file, meta, `${file.stored.slice(0, -'.jsonl'.length)}.meta.json`, { sizeBytes: file.metaBytes, mtimeMs: file.metaMtimeMs, copyDigest: file.metaDigest })
      }
    }
    return { jobs, changed }
  }

  /** Leave verified bytes in a partial file until the rest of the run has been checked. */
  async #stage(files: FileAccess, job: Job, options: CopyOptions, onBytes: (bytes: number) => void, staged: Map<Job, AbsPath>): Promise<'changed' | 'unreadable' | null> {
    const { row, sourceSizeBytes } = job
    const chunk = options.chunkBytes ?? COPY_CHUNK_BYTES
    const partial = `${row.stored}${PARTIAL}`
    const temp = await writing(() => guardedPath(this.#disk, this.#root, partial, true))
    await writing(async () => {
      if (temp.entry !== null) await this.#disk.removeFile(temp.path)
      await this.#disk.create(temp.path, new Uint8Array(0))
    })
    let verified = false
    try {
      const initial = await files.stat(row.original).catch(() => null)
      if (initial === null || initial.isDirectory || initial.sizeBytes !== sourceSizeBytes || initial.mtimeMs !== row.mtimeMs) return 'changed'
      const hash = sha256.create()
      let offset = 0
      while (offset < row.sizeBytes) {
        options.signal?.throwIfAborted()
        let bytes: Uint8Array
        try {
          bytes = await files.readRange(row.original, offset, Math.min(chunk, row.sizeBytes - offset))
        } catch {
          return 'unreadable'
        }
        if (bytes.length === 0) return 'changed'
        hash.update(bytes)
        await writing(() => this.#disk.append(temp.path, bytes))
        offset += bytes.length
        onBytes(offset)
      }
      options.signal?.throwIfAborted()
      if (bytesToHex(hash.digest()) !== row.copyDigest) return 'changed'
      const finalInfo = await files.stat(row.original).catch(() => null)
      if (finalInfo === null || finalInfo.isDirectory || finalInfo.sizeBytes !== initial.sizeBytes || finalInfo.mtimeMs !== initial.mtimeMs) return 'changed'
      staged.set(job, temp.path)
      verified = true
      return null
    } finally {
      if (!verified) await this.#disk.removeFile(temp.path).catch(() => undefined)
    }
  }

  #progress(bytesTotal: number, options: CopyOptions): { start(): void; at(bytesDone: number): void; end(): Promise<void> } {
    const { onProgress, clock } = options
    const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    let last = 0
    const send = (bytesDone: number): void => {
      onProgress?.({ kind: 'copy-progress', bytesDone, bytesTotal })
    }
    return {
      start() {
        last = clock?.() ?? 0
        send(0)
      },
      at(bytesDone) {
        if (clock !== undefined) {
          const now = clock()
          if (now - last < COPY_PROGRESS_MS) return
          last = now
        }
        // The last event is `end`'s.
        if (bytesDone < bytesTotal) send(bytesDone)
      },
      async end() {
        if (onProgress === undefined) return
        const left = clock === undefined ? 0 : last + COPY_PROGRESS_MS - clock()
        if (left > 0) await wait(left)
        send(bytesTotal)
      },
    }
  }

  /* ----------------------------------------------------------- deleting -- */

  /**
   * The stored copies `patterns` match, by the original's path or a folder its session named,
   * run by run as `copyPlanOf` excludes them. With `snapshot`, folders the index has learned
   * since the copy count too. Reads and changes nothing.
   */
  matching(patterns: readonly string[], snapshot?: ScanIndexSnapshot): MatchedCopies {
    const matches = neverCopyMatcher(patterns)
    const runs = snapshot === undefined ? new Map<AbsPath, RunId>() : runsOf(snapshot)
    const runByPath = new Map([...runs].map(([path, run]) => [keyOf(path), run]))
    const unitOf = (row: StoredCopy): string => {
      const original = keyOf(row.original)
      const transcript = original.endsWith('.meta.json') ? `${original.slice(0, -'.meta.json'.length)}.jsonl` : original
      return runByPath.get(original) ?? runByPath.get(transcript) ?? row.runId ?? original
    }
    const units = new Set<string>()
    for (const row of this.#rows.values()) {
      if (matches(row.original) || row.cwds.some(matches)) units.add(unitOf(row))
    }
    for (const log of snapshot?.files ?? []) {
      const metaMatches =
        log.runner === 'claude_code' &&
        log.isSubAgentFile &&
        log.metaBytes > 0 &&
        matches(claudeMetaPathOf(log.path))
      if (!matches(log.path) && !log.cwds.some(matches) && !metaMatches) continue
      units.add(runs.get(log.path) ?? keyOf(log.path))
    }
    const found = [...this.#rows.values()].filter((row) => units.has(unitOf(row)))
    const whole = found.filter((row) => row.complete)
    return {
      stored: found.map((row) => row.stored).sort(),
      files: whole.length,
      bytes: whole.reduce((n, row) => n + row.sizeBytes, 0),
    }
  }

  /**
   * Deletes the copies at these stored paths and says what went. One path that is not a listed
   * copy, or could lead out of the folder, refuses the whole call before anything is deleted.
   */
  remove(stored: readonly string[]): Promise<CopyTally> {
    return this.#serial(async () => {
      const listed = new Map([...this.#rows.values()].map((row) => [row.stored, row]))
      const rows: StoredCopy[] = []
      for (const target of new Set(stored)) {
        await guardedPath(this.#disk, this.#root, target)
        await guardedPath(this.#disk, this.#root, `${target}${PARTIAL}`)
        const row = listed.get(target)
        if (row === undefined) throw new StorageGuardError(target, 'which is not a listed copy')
        rows.push(row)
      }
      const gone = { files: 0, bytes: 0 }
      try {
        for (const row of rows) {
          await removeStoredFile(this.#disk, this.#root, `${row.stored}${PARTIAL}`)
          await removeStoredFile(this.#disk, this.#root, row.stored)
          this.#delete(row.original)
          if (!row.complete) continue
          gone.files += 1
          gone.bytes += row.sizeBytes
        }
      } finally {
        await this.#save()
      }
      return gone
    })
  }

  /* -------------------------------------------------------------- state -- */

  #set(row: StoredCopy): void {
    this.#rows.set(keyOf(row.original), row)
    this.#folders = null
  }

  #delete(original: AbsPath): void {
    this.#rows.delete(keyOf(original))
    this.#folders = null
  }

  async #save(): Promise<void> {
    await writing(async () => {
      const temp = await guardedPath(this.#disk, this.#root, `${MANIFEST_NAME}${PARTIAL}`, true)
      const final = await guardedPath(this.#disk, this.#root, MANIFEST_NAME)
      if (temp.entry !== null) await this.#disk.removeFile(temp.path)
      await this.#disk.create(temp.path, encodeManifest(this.#rows.values()))
      await this.#disk.rename(temp.path, final.path)
    })
  }

  #serial<T>(step: () => Promise<T>): Promise<T> {
    const next = this.#last.then(step, step)
    this.#last = next.catch(() => undefined)
    return next
  }
}
