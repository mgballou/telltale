/**
 * The one way a path under the storage folder is made, so nothing outside it is ever written
 * or removed.
 *
 * A stored path is relative, with `/` between its parts. It is refused when it is absolute or
 * has an empty, `.` or `..` part, and when any part below the storage folder is a link, the
 * last one too. With no link below the folder, the joined path cannot lead out of it. The
 * folder itself may be a link: it is the app's own choice of place.
 */

import { CoreError } from '../errors.js'
import type { AbsPath } from '../primitives.js'
import { joinPath } from '../primitives.js'
import type { DiskEntry, StorageDisk } from './disk.js'

export class StorageGuardError extends CoreError {
  readonly kind = 'storage-guard'
  readonly target: string

  constructor(target: string, why: string) {
    super(`Refused "${target}", ${why}: it may be outside the storage folder.`)
    this.name = 'StorageGuardError'
    this.target = target
  }
}

/** The parts of a stored path; refuses one that could climb or restart. Reads no disk. */
export function storedParts(target: string): readonly string[] {
  const parts = target.replaceAll('\\', '/').split('/')
  if (/^[A-Za-z]:/.test(target)) throw new StorageGuardError(target, 'which names a drive')
  if (parts.some((p) => p === '' || p === '.' || p === '..' || p.includes('\0'))) {
    throw new StorageGuardError(target, 'which is not a plain path below the folder')
  }
  return parts
}

export interface GuardedPath {
  readonly path: AbsPath
  /** What is there now. */
  readonly entry: DiskEntry | null
}

/**
 * The full path of `target` under `root`, with no link in the way. With `make`, the folders
 * above it are made, one at a time, each checked before the next.
 */
export async function guardedPath(disk: StorageDisk, root: AbsPath, target: string, make = false): Promise<GuardedPath> {
  const parts = storedParts(target)
  if (make) await disk.makeRoot(root)
  let path = root
  let entry: DiskEntry | null = null
  for (const [i, part] of parts.entries()) {
    path = joinPath(path, part)
    entry = await disk.entry(path)
    if (entry?.kind === 'link') throw new StorageGuardError(target, 'which goes through a link')
    const last = i === parts.length - 1
    if (last) break
    if (entry === null && make) await disk.makeDir(path)
    else if (entry === null) return { path: joinPath(root, ...parts), entry: null }
  }
  return { path, entry }
}

/** Removes folders the removal of `target` left empty, never `root`. */
async function prune(disk: StorageDisk, root: AbsPath, parts: readonly string[]): Promise<void> {
  for (let depth = parts.length - 1; depth > 0; depth -= 1) {
    const dir = joinPath(root, ...parts.slice(0, depth))
    if ((await disk.names(dir)).length > 0) return
    await disk.removeEmptyDir(dir)
  }
}

/** Removes one stored file. A file already gone is no error. */
export async function removeStoredFile(disk: StorageDisk, root: AbsPath, target: string): Promise<void> {
  const found = await guardedPath(disk, root, target)
  if (found.entry !== null) {
    if (found.entry.kind !== 'file') throw new StorageGuardError(target, 'which is not a file')
    await disk.removeFile(found.path)
  }
  await prune(disk, root, storedParts(target))
}
