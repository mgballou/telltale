/**
 * The pure file-access contract and streaming line reader.
 *
 * The package core never touches the disk directly. Callers supply a `FileAccess`
 * adapter (`nodeFileAccess()` in Node, `tauriFileAccess()` in Tauri, or an
 * in-memory adapter in tests).
 */

import { readLineRanges } from './line-ranges.js'
import type { AbsPath, Instant } from './primitives.js'

export interface FileStat {
  readonly sizeBytes: number
  readonly mtimeMs: Instant
  readonly isDirectory: boolean
  /** A folder that is gone, known only from the stored copies of logs it held. */
  readonly stored?: true
}

export interface DirEntry {
  readonly name: string
  readonly isDirectory: boolean
  /** A link whose target could not be reached, so `isDirectory: false` is a guess. Absent for a broken link. */
  readonly unresolved?: true
}

export interface FileAccess {
  /** `null` when nothing is at `path`. Any other failure throws FileAccessError. */
  stat(path: AbsPath): Promise<FileStat | null>
  /** Throws FileAccessError('not-found') for a missing directory; the caller decides what that means. */
  list(dir: AbsPath): Promise<readonly DirEntry[]>
  /** Up to `length` bytes from `offset`. Fewer bytes at end of file; an empty array past it. */
  readRange(path: AbsPath, offset: number, length: number): Promise<Uint8Array>
}

export interface LineChunk {
  readonly lines: readonly string[]
  readonly startOffset: number
  readonly endOffset: number
}

export interface ReadLinesOptions {
  readonly chunkBytes?: number
  readonly signal?: AbortSignal
}

/**
 * Reads forward from `from`; the last chunk stops at the last complete line.
 *
 * Trailing bytes with no `\n` are held back so a file caught mid-write can be
 * resumed from the last chunk's `endOffset`. Decodes UTF-8 with `stream: true`
 * so multi-byte characters split across chunk boundaries never break.
 */
export async function* readLines(
  files: FileAccess,
  path: AbsPath,
  from: number,
  options?: ReadLinesOptions,
): AsyncIterable<LineChunk> {
  for await (const { lines, startOffset, endOffset } of readLineRanges(files, path, from, options, false)) yield { lines, startOffset, endOffset }
}
