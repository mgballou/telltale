/**
 * The storage folder: copies log files into it, says which stored copies a never-copy pattern
 * matches, and deletes them. Every path goes through `guard.ts`.
 *
 * - New paths are recorded for cleanup before the first byte is written. Replacements
 *   use fresh paths, and a single line added to the manifest publishes the run.
 * - A pass writes the manifest whole once, when it ends. A stop before that leaves the lines,
 *   which say the same.
 * - A run is verified again after staging. Any failed check leaves its committed files alone.
 * - A copy takes the bytes the index has read, and no more: a line written since the last scan
 *   has not been checked against the never-copy patterns.
 * - Within one process, copies and deletes sharing a storage root run one at a time.
 *
 * Pure: the disk comes in as a `StorageDisk`, the logs as a `FileAccess`, the clock as an
 * option.
 */

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

import { claudeMetaPathOf } from '../claude-head.js'
import { CoreError } from '../errors.js'
import type { DirEntry, FileAccess, FileStat } from '../file-access.js'
import type { AbsPath, RunId } from '../primitives.js'
import { instant } from '../primitives.js'
import type { ScanIndexSnapshot } from '../scan-index.js'
import type { StorageDisk } from './disk.js'
import { guardedPath, removeStoredFile, StorageGuardError, storedParts } from './guard.js'
import type { StoredCopy } from './manifest.js'
import { decodeManifest, encodeChange, encodeManifest, keyOf, MANIFEST_NAME, PARTIAL } from './manifest.js'
import { neverCopyMatcher } from './patterns.js'
import type { CopyCheck, CopyFile, CopyPlan, CopyTally } from './plan.js'
import { logMatches, runsOf } from './plan.js'

/** The storage folder is full, unwritable, or holds a list this cannot read. */
export class StorageError extends CoreError {
  readonly kind = 'storage-failed'

  constructor(why: string) {
    super(why)
    this.name = 'StorageError'
  }
}

export const COPY_CHUNK_BYTES = 4 * 1024 * 1024
/** Native storage reads are capped at 16 MiB; keep manifest reads comfortably below that. */
const MANIFEST_READ_CHUNK_BYTES = 4 * 1024 * 1024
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
  readonly row: StoredCopy
  readonly check: CopyCheck
  readonly write: boolean
  readonly previous: StoredCopy | undefined
}

interface Group {
  readonly jobs: Job[]
  readonly checks: CopyCheck[]
}

/** A Claude Code sub-agent's transcript, which has a meta file beside it. */
const SUB_AGENT = /[\\/]subagents[\\/]agent-[^\\/]+\.jsonl$/

/**
 * The files a listed row owns. Only older writers list a row as incomplete: they saved it so
 * before writing its staging file, which a stop then leaves behind. A staging path beside a
 * complete row is not that row's.
 */
const filesOf = (row: StoredCopy): readonly string[] =>
  row.complete ? [row.stored] : [row.stored + PARTIAL, row.stored]

const mutations = new Map<string, Promise<unknown>>()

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
  /** Committed manifest rows, by original path. */
  #rows = new Map<string, StoredCopy>()
  /** Committed copies that failed this handle's disk check. */
  #unavailable = new Set<StoredCopy>()
  /** Folders of the originals, rebuilt after a change. */
  #folders: ReadonlyMap<string, ReadonlyMap<string, boolean>> | null = null
  #cleanup: readonly string[] = []
  /** What the manifest on disk is. `unknown`: a write to it failed, and may have landed or not. */
  #list: 'whole' | 'lines' | 'cut' | 'unknown' = 'whole'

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
    const chunks: Uint8Array[] = []
    for (let offset = 0; offset < list.entry.sizeBytes;) {
      const chunk = await disk.readRange(list.path, offset, Math.min(MANIFEST_READ_CHUNK_BYTES, list.entry.sizeBytes - offset))
      if (chunk.length === 0) break
      chunks.push(chunk)
      offset += chunk.length
    }
    const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0))
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.length
    }
    const manifest = decodeManifest(bytes)
    if (manifest === null) throw new StorageError(`The storage folder's ${MANIFEST_NAME} could not be read.`)
    const reserved = new Set([MANIFEST_NAME, ...manifest.copies.map((row) => row.stored)]
      .flatMap((path) => [path, path + PARTIAL]).map((path) => keyOf(path).toLowerCase()))
    for (const target of manifest.cleanup) {
      storedParts(target)
      if (reserved.has(keyOf(target).toLowerCase())) {
        throw new StorageGuardError(target, 'which is still in use')
      }
    }
    store.#cleanup = manifest.cleanup
    store.#list = manifest.list
    for (const row of manifest.copies) storedParts(row.stored)
    for (const row of manifest.copies) {
      store.#rows.set(keyOf(row.original), row)
      if (!row.complete) continue
      const found = await guardedPath(disk, root, row.stored).catch(() => null)
      if (found?.entry?.kind !== 'file' || found.entry.sizeBytes !== row.sizeBytes) {
        store.#unavailable.add(row)
      }
    }
    return store
  }

  #isAvailable(row: StoredCopy): boolean {
    return row.complete && !this.#unavailable.has(row)
  }

  /** Every file listed, whole or not. */
  copies(): readonly StoredCopy[] {
    return [...this.#rows.values()].map((row) => this.#unavailable.has(row) ? { ...row, complete: false } : row)
  }

  /** `StoragePolicy.storedCopyBytes`: the bytes of the whole copies. */
  get storedCopyBytes(): number {
    let bytes = 0
    for (const row of this.#rows.values()) if (this.#isAvailable(row)) bytes += row.sizeBytes
    return bytes
  }

  /* ------------------------------------------------------------ reading -- */

  /** The whole copy of `original`, or `null`. */
  copyOf(original: AbsPath): StoredCopy | null {
    const row = this.#rows.get(keyOf(original))
    return row !== undefined && this.#isAvailable(row) ? row : null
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
      if (!this.#isAvailable(row)) continue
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
    const skipped: SkippedFile[] = (plan.unread ?? []).map((original) => ({ original, why: 'unreadable' }))
    const groups = await this.#jobs(plan)
    const bytesTotal = [...groups.values()].flatMap((group) => group.jobs).reduce((sum, job) => sum + (job.write ? job.row.sizeBytes : 0), 0)
    const progress = this.#progress(bytesTotal, options)
    progress.start()
    let copiedFiles = 0
    let copiedBytes = 0
    let done = 0
    for (const { jobs, checks } of groups.values()) {
      options.signal?.throwIfAborted()
      const writes = jobs.filter((job) => job.write)
      if (writes.length > 0) {
        await this.#record([], writes.flatMap(({ row }) => [row.stored + PARTIAL, row.stored]))
        try {
          const failed = await this.#stageRun(files, checks, writes, options, (bytes) => {
            progress.at(done + bytes)
          })
          if (failed === null) {
            await this.#record(jobs.map((job) => job.row), writes.flatMap(({ previous }) => previous === undefined ? [] : filesOf(previous)))
            copiedFiles += writes.length
            copiedBytes += writes.reduce((sum, job) => sum + job.row.sizeBytes, 0)
          } else {
            skipped.push(failed)
            for (const { row } of writes) {
              if (row.original !== failed.original) skipped.push({ original: row.original, why: 'changed' })
            }
          }
        } catch (error) {
          // If cleanup is also refused, the committed manifest still names those paths.
          await this.#clearPending().catch(() => undefined)
          throw error
        }
        await this.#clearPending()
        done += writes.reduce((sum, job) => sum + job.row.sizeBytes, 0)
        progress.at(done)
      } else if (jobs.some(({ row, previous }) => previous !== undefined &&
        (row.runId !== previous.runId || row.cwds.length !== previous.cwds.length))) {
        await this.#record(jobs.map((job) => job.row), [])
      }
    }
    await progress.end()
    return { copiedFiles, copiedBytes, skipped }
  }

  async #jobs(plan: CopyPlan): Promise<Map<string, Group>> {
    const groups = new Map<string, Group>()
    const pathKey = (path: string): string => keyOf(path).toLowerCase()
    const listed = [MANIFEST_NAME, ...[...this.#rows.values()].map((row) => row.stored)]
    const taken = new Set(listed.flatMap((path) => [pathKey(path), pathKey(path + PARTIAL)]))
    const free = async (stored: string): Promise<boolean> => {
      for (const path of [stored, stored + PARTIAL]) {
        if (taken.has(pathKey(path))) return false
        const found = await writing(() => guardedPath(this.#disk, this.#root, path))
        if (found.entry !== null) return false
      }
      return true
    }
    const place = async (wanted: string): Promise<string> => {
      let stored = wanted
      for (let n = 2; !await free(stored); n += 1) {
        stored = wanted.replace(/(\.meta\.json|\.[^./]*)?$/, (ext) => `~${String(n)}${ext}`)
      }
      taken.add(pathKey(stored))
      taken.add(pathKey(stored + PARTIAL))
      return stored
    }
    const consider = async (group: Group, file: CopyFile, stored: string, check: CopyCheck): Promise<void> => {
      const { original, sizeBytes, mtimeMs, copyDigest } = check
      const previous = this.#rows.get(keyOf(original))
      const cwds = [...new Set([...(previous?.cwds ?? []), ...file.cwds])]
      const runId = file.runId ?? previous?.runId ?? null
      const write = previous === undefined || !this.#isAvailable(previous) || previous.sizeBytes !== sizeBytes ||
        previous.mtimeMs !== mtimeMs || previous.copyDigest !== copyDigest
      const row: StoredCopy = {
        original, sourceId: file.sourceId, runner: file.runner, runId, cwds, complete: true,
        stored: write ? await place(stored) : previous.stored,
        sizeBytes, mtimeMs: mtimeMs ?? instant(0), ...(copyDigest === null ? {} : { copyDigest }),
      }
      group.jobs.push({ row, check, write, previous })
      group.checks.push(check)
    }
    for (const file of plan.files) {
      const key = file.runId ?? this.#rows.get(keyOf(file.original))?.runId ?? file.original
      const group = groups.get(key) ?? { jobs: [], checks: [] }
      groups.set(key, group)
      await consider(group, file, file.stored, file)
      if (file.runner === 'claude_code' && SUB_AGENT.test(file.original) && file.metaBytes > 0) {
        await consider(group, file, `${file.stored.slice(0, -'.jsonl'.length)}.meta.json`, {
          original: claudeMetaPathOf(file.original),
          sizeBytes: file.metaBytes, mtimeMs: file.metaMtimeMs, copyDigest: file.metaDigest,
        })
      }
      group.checks.push(...file.metadataChecks ?? [])
    }
    return groups
  }

  async #stageRun(files: FileAccess, checks: readonly CopyCheck[], writes: readonly Job[], options: CopyOptions, onBytes: (bytes: number) => void): Promise<SkippedFile | null> {
    let done = 0
    for (const job of writes) {
      const temp = await writing(() => guardedPath(this.#disk, this.#root, job.row.stored + PARTIAL, true))
      await writing(() => this.#disk.create(temp.path, new Uint8Array(0)))
      const failure = await this.#verify(files, job.check, options, async (bytes, offset) => {
        await writing(() => this.#disk.append(temp.path, bytes))
        onBytes(done + offset)
      })
      if (failure !== null) return failure
      done += job.row.sizeBytes
      await writing(async () => {
        const final = await guardedPath(this.#disk, this.#root, job.row.stored)
        await this.#disk.rename(temp.path, final.path)
      })
    }
    // Include siblings whose saved copies already match the plan, and check the sources
    // again after staging the last sibling. The source filesystem supplies no snapshot.
    for (const check of checks) {
      const failure = await this.#verify(files, check, options)
      if (failure !== null) return failure
    }
    for (const check of checks) {
      const failure = await this.#checkStat(files, check)
      if (failure !== null) return failure
    }
    options.signal?.throwIfAborted()
    return null
  }

  async #checkStat(files: FileAccess, { original, sizeBytes, sourceSizeBytes, mtimeMs }: CopyCheck): Promise<SkippedFile | null> {
    let info: FileStat | null
    try {
      info = await files.stat(original)
    } catch {
      return { original, why: 'unreadable' }
    }
    if (mtimeMs === null && sizeBytes === 0 && (info === null || info.isDirectory || info.sizeBytes === 0)) return null
    if (info === null || info.isDirectory) return { original, why: 'gone' }
    if (info.sizeBytes !== (sourceSizeBytes ?? sizeBytes) || (mtimeMs !== null && info.mtimeMs !== mtimeMs)) {
      return { original, why: 'changed' }
    }
    return null
  }

  async #verify(files: FileAccess, check: CopyCheck, options: CopyOptions, append?: (bytes: Uint8Array, offset: number) => Promise<void>): Promise<SkippedFile | null> {
    options.signal?.throwIfAborted()
    const { original, sizeBytes, copyDigest } = check
    const failure = await this.#checkStat(files, check)
    if (failure !== null) return failure
    const hash = sha256.create()
    let offset = 0
    while (offset < sizeBytes) {
      options.signal?.throwIfAborted()
      let bytes: Uint8Array
      try {
        bytes = await files.readRange(original, offset, Math.min(options.chunkBytes ?? COPY_CHUNK_BYTES, sizeBytes - offset))
      } catch {
        return { original, why: 'unreadable' }
      }
      if (bytes.length === 0 || bytes.length > sizeBytes - offset) return { original, why: 'changed' }
      hash.update(bytes)
      offset += bytes.length
      await append?.(bytes, offset)
    }
    if (bytesToHex(hash.digest()) !== copyDigest) return { original, why: 'changed' }
    return this.#checkStat(files, check)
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
      if (!logMatches(log, matches)) continue
      units.add(runs.get(log.path) ?? keyOf(log.path))
    }
    const found = [...this.#rows.values()].filter((row) => units.has(unitOf(row)))
    const whole = found.filter((row) => this.#isAvailable(row))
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
        const row = listed.get(target)
        if (row === undefined) throw new StorageGuardError(target, 'which is not a listed copy')
        for (const path of filesOf(row)) await guardedPath(this.#disk, this.#root, path)
        rows.push(row)
      }
      const gone = { files: 0, bytes: 0 }
      try {
        for (const row of rows) {
          for (const path of filesOf(row)) await removeStoredFile(this.#disk, this.#root, path)
          this.#delete(row.original)
          if (!this.#isAvailable(row)) continue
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

  #delete(original: AbsPath): void {
    this.#rows.delete(keyOf(original))
    this.#folders = null
  }

  /** Writes the manifest whole, in one rename. */
  async #save(): Promise<void> {
    await this.#write(async () => {
      const temp = await guardedPath(this.#disk, this.#root, `${MANIFEST_NAME}${PARTIAL}`, true)
      const final = await guardedPath(this.#disk, this.#root, MANIFEST_NAME)
      if (temp.entry !== null) await this.#disk.removeFile(temp.path)
      await this.#disk.create(temp.path, encodeManifest(this.#rows.values(), this.#cleanup))
      try {
        await this.#disk.rename(temp.path, final.path)
      } catch (error) {
        await this.#disk.removeFile(temp.path).catch(() => undefined)
        throw error
      }
    }, 'whole')
  }

  /** Adds one change to the manifest's end, so its cost does not grow with the copies listed. */
  async #record(changed: readonly StoredCopy[], cleanup: readonly string[]): Promise<void> {
    const { path, entry } = await writing(() => guardedPath(this.#disk, this.#root, MANIFEST_NAME))
    if (entry === null || this.#list === 'cut' || this.#list === 'unknown') await this.#save()
    await this.#write(() => this.#disk.append(path, encodeChange(changed, cleanup)), 'lines')
    for (const row of changed) this.#rows.set(keyOf(row.original), row)
    this.#cleanup = cleanup
    this.#folders = null
  }

  async #write(step: () => Promise<void>, then: 'whole' | 'lines'): Promise<void> {
    this.#list = 'unknown'
    await writing(step)
    this.#list = then
  }

  async #clearPending(): Promise<void> {
    // After a failed write only the disk can say which files the manifest names.
    if (this.#list === 'unknown') await this.#reload()
    if (this.#cleanup.length === 0) return
    for (const target of this.#cleanup) {
      await writing(() => removeStoredFile(this.#disk, this.#root, target))
    }
    await this.#record([], [])
  }

  async #reload(): Promise<void> {
    const current = await CopyStore.open(this.#disk, this.#root)
    this.#rows = current.#rows
    this.#unavailable = current.#unavailable
    this.#cleanup = current.#cleanup
    this.#list = current.#list
    this.#folders = null
  }

  #serial<T>(step: () => Promise<T>): Promise<T> {
    const key = keyOf(this.#root).replace(/\/+$/, '').toLowerCase()
    const next = (mutations.get(key) ?? Promise.resolve()).then(async () => {
      // Another handle may have committed since this one was opened.
      await this.#reload()
      try {
        await this.#clearPending()
        return await step()
      } finally {
        // The lines say the same as the whole list, so a refusal here loses nothing.
        if (this.#list !== 'whole') await this.#save().catch(() => undefined)
      }
    })
    const tail = next.catch(() => undefined)
    mutations.set(key, tail)
    void tail.then(() => {
      if (mutations.get(key) === tail) mutations.delete(key)
    })
    return next
  }
}
