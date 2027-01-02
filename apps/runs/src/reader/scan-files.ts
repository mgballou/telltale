// The `FileAccess` one scan reads through, in the worker. `ScanIndex` asks for one thing
// at a time, and each ask crosses to the window, to Rust and, for a WSL source, over the
// share, so the time goes to round trips rather than bytes. This view keeps several of
// those trips in flight, in two ways:
//
// - A folder listing carries each file's size and time (`reader_list`), so the `stat`
//   that `ScanIndex` makes of every file it found is answered from the listing.
// - Reads ahead. A read of `SEQUENTIAL_CHUNK` bytes or more starts the next
//   `SEQUENTIAL_DEPTH` chunks of the same file. In a full scan, which reads every file, a log's
//   first chunk also starts its `agent-<id>.meta.json`, whole, as a Claude Code sub-agent's
//   head asks for next. `ScanIndex` itself keeps many logs open at once. At most
//   `READ_AHEAD_BYTES` wait at once.
//
// Each answer is used once, then forgotten, and the whole view ends with its scan. Once
// the scan's signal aborts, the view starts nothing new, and a read still on its way rejects at
// once: Rust finishes it, but the scan does not wait.

import { absPath, joinPath } from 'agent-logs'
import type { AbsPath, DirEntry, FileAccess, FileStat } from 'agent-logs'
import { instant } from 'agent-logs'

import type { BatchedReadOptions, ListedEntry } from './bridge'

/** What the view reads through: the window, over the bridge. */
export interface ListingFiles {
  stat(path: AbsPath): Promise<FileStat | null>
  list(path: AbsPath): Promise<readonly ListedEntry[]>
  read(path: AbsPath, offset: number, length: number, options?: BatchedReadOptions): Promise<Uint8Array>
}

/** How many listings may be in flight at once. */
export const PARALLEL = 32
/** How many reads ahead may be in flight at once. */
export const READS_AHEAD = 16
/** The most bytes read ahead and not yet used. */
export const READ_AHEAD_BYTES = 64 * 1024 * 1024
/** Reads this long are a file read through in order, so the next chunks are read ahead. */
export const SEQUENTIAL_CHUNK = 512 * 1024
/** How many chunks of such a file are read ahead. */
export const SEQUENTIAL_DEPTH = 3

export interface ScanFilesCounts {
  listings: number
  stats: number
  statsFromListings: number
  reads: number
  readsAhead: number
  readsAheadUsed: number
  bytesRead: number
  /** Batches of reads that came back with no answer, so each read was asked for again alone. */
  failedBatches: number
}

/** A gate that lets at most `limit` calls run at once. */
function gate(limit: number): <R>(fn: () => Promise<R>) => Promise<R> {
  let running = 0
  const waiting: (() => void)[] = []
  return async <R>(fn: () => Promise<R>): Promise<R> => {
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve))
    running += 1
    try {
      return await fn()
    } finally {
      running -= 1
      waiting.shift()?.()
    }
  }
}

export interface ScanFiles extends FileAccess {
  readonly counts: Readonly<ScanFilesCounts>
}

interface Ahead {
  readonly promise: Promise<Uint8Array>
  readonly length: number
}

const isLog = (name: string): boolean => name.endsWith('.jsonl')
const keyOf = (path: AbsPath, offset: number, length: number): string => `${path}\n${String(offset)}\n${String(length)}`

export interface ScanFilesOptions {
  /** Stops new listings and reads ahead. */
  readonly signal?: AbortSignal
  /** Read a sub-agent's meta file ahead with its log: only when the scan reads every file. */
  readonly metaWithLog?: boolean
}

export function scanFiles(inner: ListingFiles, options: ScanFilesOptions = {}): ScanFiles {
  const { signal, metaWithLog = false } = options
  const stats = new Map<AbsPath, FileStat>()
  const sizes = new Map<AbsPath, number>()
  const started = new Set<AbsPath>()
  const readAhead = new Map<string, Ahead>()
  let aheadBytes = 0
  const listing = gate(PARALLEL)
  const reading = gate(READS_AHEAD)
  const counts: ScanFilesCounts = {
    listings: 0,
    stats: 0,
    statsFromListings: 0,
    reads: 0,
    readsAhead: 0,
    readsAheadUsed: 0,
    bytesRead: 0,
    failedBatches: 0,
  }

  const readNow = (path: AbsPath, offset: number, length: number): Promise<Uint8Array> =>
    inner.read(path, offset, length, {
      signal,
      onFailedBatch: () => {
        counts.failedBatches += 1
      },
    })

  const stops = new Set<() => void>()
  signal?.addEventListener('abort', () => {
    for (const stop of stops) stop()
    stops.clear()
  }, { once: true })
  /** `pending`, or the signal's reason as soon as it aborts. */
  const unlessStopped = <T>(pending: Promise<T>): Promise<T> => {
    if (signal === undefined) return pending
    return new Promise<T>((resolve, reject) => {
      const stop = (): void => {
        reject(signal.reason instanceof Error ? signal.reason : new Error('The scan was cancelled'))
      }
      stops.add(stop)
      pending.then(resolve, reject).finally(() => stops.delete(stop))
    })
  }

  const listNow = (dir: AbsPath): Promise<readonly ListedEntry[]> => {
    counts.listings += 1
    return listing(() => inner.list(dir))
  }

  const prefetch = (path: AbsPath, offset: number, length: number): void => {
    if (signal?.aborted === true || length === 0) return
    const size = sizes.get(path)
    if (size !== undefined && offset >= size) return
    const key = keyOf(path, offset, length)
    if (readAhead.has(key) || aheadBytes + length > READ_AHEAD_BYTES) return
    const promise = reading(() => (signal?.aborted === true ? Promise.resolve(new Uint8Array(0)) : readNow(path, offset, length)))
    // The scan may never ask for it; its failure must not go unheard.
    promise.catch(() => undefined)
    readAhead.set(key, { promise, length })
    aheadBytes += length
    counts.readsAhead += 1
  }

  /** A sub-agent log's `.meta.json`, whole, when the listing showed one. */
  const prefetchMeta = (log: AbsPath): void => {
    const meta = absPath(`${log.slice(0, -'.jsonl'.length)}.meta.json`)
    const size = sizes.get(meta)
    if (size !== undefined && size > 0 && !started.has(meta)) prefetch(meta, 0, size)
  }

  const readAheadFrom = (path: AbsPath, offset: number, length: number): void => {
    if (length >= SEQUENTIAL_CHUNK) {
      for (let k = 1; k <= SEQUENTIAL_DEPTH; k += 1) prefetch(path, offset + k * length, length)
    }
    if (metaWithLog && offset === 0 && isLog(path)) prefetchMeta(path)
  }

  return {
    counts,

    async stat(path) {
      const known = stats.get(path)
      if (known !== undefined) {
        stats.delete(path)
        counts.statsFromListings += 1
        return known
      }
      counts.stats += 1
      return inner.stat(path)
    },

    async list(dir): Promise<readonly DirEntry[]> {
      const entries = await unlessStopped(listNow(dir))
      for (const entry of entries) {
        const path = joinPath(dir, entry.name)
        if (!entry.isDirectory) {
          stats.set(path, { sizeBytes: entry.sizeBytes, mtimeMs: instant(entry.mtimeMs), isDirectory: false })
          sizes.set(path, entry.sizeBytes)
        }
      }
      return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory }))
    },

    async readRange(path, offset, length) {
      signal?.throwIfAborted()
      counts.reads += 1
      started.add(path)
      const key = keyOf(path, offset, length)
      const hit = readAhead.get(key)
      let pending: Promise<Uint8Array>
      if (hit !== undefined) {
        readAhead.delete(key)
        aheadBytes -= hit.length
        counts.readsAheadUsed += 1
        pending = hit.promise
      } else {
        pending = readNow(path, offset, length)
      }
      readAheadFrom(path, offset, length)
      const bytes = await unlessStopped(pending)
      counts.bytesRead += bytes.length
      return bytes
    },
  }
}
