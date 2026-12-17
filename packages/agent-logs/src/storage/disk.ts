/**
 * What the copy store asks of the disk its storage folder is on. The core never touches a disk
 * itself: `agent-logs/node` has one of these, and the app brings its own.
 */

import type { AbsPath } from '../primitives.js'

/** What is at a path itself, a link not followed. */
export interface DiskEntry {
  readonly kind: 'file' | 'directory' | 'link' | 'other'
  readonly sizeBytes: number
}

export interface StorageDisk {
  /** `null` when nothing is there. Never follows a link at `path`. */
  entry(path: AbsPath): Promise<DiskEntry | null>
  /** The names in a folder; `[]` when it is gone. */
  names(dir: AbsPath): Promise<readonly string[]>
  /** Makes the folder and any above it. Only the storage folder itself is made this way. */
  makeRoot(dir: AbsPath): Promise<void>
  /** Makes one folder; one already there is left as it is. */
  makeDir(dir: AbsPath): Promise<void>
  /** A new file with these bytes; fails when anything is already at `path`, a link too. */
  create(path: AbsPath, bytes: Uint8Array): Promise<void>
  append(path: AbsPath, bytes: Uint8Array): Promise<void>
  readRange(path: AbsPath, offset: number, length: number): Promise<Uint8Array>
  /** Replaces `to` when it is there. */
  rename(from: AbsPath, to: AbsPath): Promise<void>
  /** Removes one file or link, and never a folder. A path already gone is no error. */
  removeFile(path: AbsPath): Promise<void>
  /** Removes a folder that holds nothing; leaves any other. */
  removeEmptyDir(dir: AbsPath): Promise<void>
}
