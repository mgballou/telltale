// The `FileAccess` one scan reads through, in the worker. `ScanIndex` asks for one thing
// at a time, and each ask crosses to the window, to Rust and, for a WSL source, over the
// share, so the time goes to round trips rather than bytes. This view keeps several of
// those trips in flight, in three ways:
//
// - A folder listing carries each file's size and time (`reader_list`), so the `stat`
//   that `ScanIndex` makes of every file it found is answered from the listing.
// - When a folder is listed, its subfolders are listed too, one level ahead.
// - Reads ahead. A read of `SEQUENTIAL_CHUNK` bytes or more starts the next
//   `SEQUENTIAL_DEPTH` chunks of the same file. In a full scan, which reads every file, a file's first chunk also starts
//   the same read for the next `READ_AHEAD_FILES` log files in listing order, the order
//   the scan reads them in, and reads each one's `agent-<id>.meta.json` whole, as a
//   Claude Code sub-agent's head does next. At most `READ_AHEAD_BYTES` wait at once.
//
// Each answer is used once, then forgotten, and the whole view ends with its scan. Once
// the scan's signal aborts, the view starts nothing new; reads already sent finish.

import { absPath, joinPath } from 'agent-logs'
import type { AbsPath, DirEntry, FileAccess, FileStat } from 'agent-logs'
import { instant } from 'agent-logs'

import type { ListedEntry } from './bridge'

/** What the view reads through: the window, over the bridge. */
export interface ListingFiles {
  stat(path: AbsPath): Promise<FileStat | null>
  list(path: AbsPath): Promise<readonly ListedEntry[]>
  read(path: AbsPath, offset: number, length: number): Promise<Uint8Array>
}

/** How many listings may be in flight at once. */
export const PARALLEL = 32
/** How many reads ahead may be in flight at once. */
export const READS_AHEAD = 16
/** How many of the next log files get their first chunk read ahead. */
export const READ_AHEAD_FILES = 16
/** The most bytes read ahead and not yet used. */
export const READ_AHEAD_BYTES = 64 * 1024 * 1024
/** Reads this long are a file read through in order, so the next chunks are read ahead. */
export const SEQUENTIAL_CHUNK = 512 * 1024
/** How many chunks of such a file are read ahead. */
export const SEQUENTIAL_DEPTH = 3

export interface ScanFilesCounts {
  listings: number
  listingsAhead: number
  listingsUsed: number
  stats: number
  statsFromListings: number
  reads: number
  readsAhead: number
  readsAheadUsed: number
  bytesRead: number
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
  /** Read the first chunk of the next log files ahead: only when the scan reads every file. */
  readonly acrossFiles?: boolean
}

export function scanFiles(inner: ListingFiles, options: ScanFilesOptions = {}): ScanFiles {
  const { signal, acrossFiles = false } = options
  const stats = new Map<AbsPath, FileStat>()
  const sizes = new Map<AbsPath, number>()
  const listedAhead = new Map<AbsPath, Promise<readonly ListedEntry[]>>()
  const logs: AbsPath[] = []
  const logIndex = new Map<AbsPath, number>()
  const started = new Set<AbsPath>()
  const readAhead = new Map<string, Ahead>()
  let aheadBytes = 0
  const listing = gate(PARALLEL)
  const reading = gate(READS_AHEAD)
  const counts: ScanFilesCounts = {
    listings: 0,
    listingsAhead: 0,
    listingsUsed: 0,
    stats: 0,
    statsFromListings: 0,
    reads: 0,
    readsAhead: 0,
    readsAheadUsed: 0,
    bytesRead: 0,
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
    const promise = reading(() => (signal?.aborted === true ? Promise.resolve(new Uint8Array(0)) : inner.read(path, offset, length)))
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
    if (!acrossFiles || offset !== 0) return
    const at = logIndex.get(path)
    if (at === undefined) return
    prefetchMeta(path)
    let queued = 0
    for (let i = at + 1; i < logs.length && queued < READ_AHEAD_FILES; i += 1) {
      const next = logs[i]
      if (next === undefined || started.has(next)) continue
      prefetch(next, 0, length)
      prefetchMeta(next)
      queued += 1
    }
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
      let pending = listedAhead.get(dir)
      if (pending === undefined) pending = listNow(dir)
      else {
        listedAhead.delete(dir)
        counts.listingsUsed += 1
      }
      const entries = await pending
      for (const entry of entries) {
        const path = joinPath(dir, entry.name)
        if (!entry.isDirectory) {
          stats.set(path, { sizeBytes: entry.sizeBytes, mtimeMs: instant(entry.mtimeMs), isDirectory: false })
          sizes.set(path, entry.sizeBytes)
          if (isLog(entry.name) && !logIndex.has(path)) {
            logIndex.set(path, logs.length)
            logs.push(path)
          }
        } else if (!listedAhead.has(path) && signal?.aborted !== true) {
          const next = listNow(path)
          next.catch(() => undefined)
          counts.listingsAhead += 1
          listedAhead.set(path, next)
        }
      }
      return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory }))
    },

    async readRange(path, offset, length) {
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
        pending = inner.read(path, offset, length)
      }
      readAheadFrom(path, offset, length)
      const bytes = await pending
      counts.bytesRead += bytes.length
      return bytes
    },
  }
}
