/**
 * `FileAccess` over `@tauri-apps/plugin-fs` v2.
 *
 * The package carries no Tauri dependency: the app passes the plugin in
 * (`tauriFileAccess(fs)` with `import * as fs from '@tauri-apps/plugin-fs'`),
 * and `TauriFsSubset` names only the calls the adapter makes. The app's
 * typecheck holds the real plugin to this shape.
 *
 * The plugin checks every path against the app's file scope, which opens the
 * source folders and nothing else. A path outside them rejects with
 * `FileAccessError('permission-denied')`.
 */

import { FileAccessError, InvalidQuantity } from '../errors.js'
import type { DirEntry, FileAccess, FileStat } from '../file-access.js'
import type { AbsPath } from '../primitives.js'
import { instant } from '../primitives.js'
import { isScopeRefusal, reasonOfPluginError } from './plugin-error.js'

/** `FileInfo` from `stat`, as far as the adapter reads it. */
export interface TauriFileInfo {
  readonly isDirectory: boolean
  readonly size: number
  readonly mtime: Date | null
}

/** `DirEntry` from `readDir`. A symlink reports `isDirectory: false`, so the adapter stats it. */
export interface TauriDirEntry {
  readonly name: string
  readonly isDirectory: boolean
  readonly isSymlink: boolean
}

/** `SeekMode.Start` in the plugin's `SeekMode` enum. */
export const SEEK_START = 0

/** A `FileHandle` from `open`. `read` resolves to `null` at end of file. */
export interface TauriFileHandle {
  read(buffer: Uint8Array): Promise<number | null>
  seek(offset: number, whence: typeof SEEK_START): Promise<number>
  close(): Promise<void>
}

/**
 * The part of `@tauri-apps/plugin-fs` 2.7 the adapter calls: `stat`, `readDir`,
 * and `open`, then `seek`, `read` and `close` on the handle. The capability
 * file must grant `fs:allow-stat`, `fs:allow-read-dir`, `fs:allow-open`,
 * `fs:allow-seek` and `fs:allow-read`.
 */
export interface TauriFsSubset {
  stat(path: string): Promise<TauriFileInfo>
  readDir(path: string): Promise<readonly TauriDirEntry[]>
  open(path: string, options: { readonly read: true }): Promise<TauriFileHandle>
}

function checkedRangeArg(value: number, what: string): number {
  if (!Number.isFinite(value)) throw InvalidQuantity.notFinite(what, value)
  if (!Number.isInteger(value)) throw InvalidQuantity.notInteger(what, value)
  if (value < 0) throw InvalidQuantity.negative(what, value)
  return value
}

function toFileAccessError(path: AbsPath, thrown: unknown): FileAccessError {
  if (thrown instanceof FileAccessError) return thrown
  const reason = reasonOfPluginError(thrown)
  return FileAccessError.of(reason, path, reason === 'io' ? describe(thrown) : undefined)
}

function describe(thrown: unknown): string {
  if (typeof thrown === 'string') return thrown
  return thrown instanceof Error ? thrown.message : String(thrown)
}

function fileStatOf(info: TauriFileInfo): FileStat {
  const mtimeMs = info.mtime === null ? 0 : info.mtime.getTime()
  return {
    sizeBytes: info.size,
    mtimeMs: instant(Number.isFinite(mtimeMs) ? Math.round(mtimeMs) : 0),
    isDirectory: info.isDirectory,
  }
}

/** Joins a listed name onto its folder with the folder's own separator. */
function childOf(dir: AbsPath, name: string): string {
  const separator = dir.includes('\\') && !dir.includes('/') ? '\\' : '/'
  return dir.endsWith(separator) ? `${dir}${name}` : `${dir}${separator}${name}`
}

/**
 * `FileAccess` backed by the Tauri fs plugin. Every call goes through the
 * plugin's scope check; nothing here widens or narrows it.
 */
export function tauriFileAccess(fs: TauriFsSubset): FileAccess {
  async function statOrNull(path: AbsPath): Promise<FileStat | null> {
    try {
      return fileStatOf(await fs.stat(path))
    } catch (thrown) {
      const reason = reasonOfPluginError(thrown)
      // A path under a file is "not a directory" on POSIX; Node's adapter calls that missing too.
      if (reason === 'not-found' || reason === 'not-a-directory') return null
      throw toFileAccessError(path, thrown)
    }
  }

  async function entryOf(dir: AbsPath, entry: TauriDirEntry): Promise<DirEntry> {
    if (!entry.isSymlink) return { name: entry.name, isDirectory: entry.isDirectory }
    try {
      const target = await fs.stat(childOf(dir, entry.name))
      return { name: entry.name, isDirectory: target.isDirectory }
    } catch (thrown) {
      const reason = reasonOfPluginError(thrown)
      // As the Node adapter does: a broken link holds nothing, and any other failure may hide a folder.
      return { name: entry.name, isDirectory: false, ...(reason === 'not-found' || reason === 'not-a-directory' ? {} : { unresolved: true }) }
    }
  }

  /** Windows refuses to open a folder with "Access is denied"; a stat tells that apart from a real refusal. */
  async function openError(path: AbsPath, thrown: unknown): Promise<FileAccessError> {
    const reason = reasonOfPluginError(thrown)
    // A path under a file: POSIX says "not a directory", which for a read means nothing is there.
    if (reason === 'not-a-directory') return FileAccessError.notFound(path)
    if (isScopeRefusal(thrown) || reason !== 'permission-denied') return toFileAccessError(path, thrown)
    try {
      const info = await fs.stat(path)
      if (info.isDirectory) return FileAccessError.notAFile(path)
    } catch {
      // Keep the open's own answer.
    }
    return toFileAccessError(path, thrown)
  }

  return {
    stat: statOrNull,

    async list(dir: AbsPath): Promise<readonly DirEntry[]> {
      let entries: readonly TauriDirEntry[]
      try {
        entries = await fs.readDir(dir)
      } catch (thrown) {
        throw toFileAccessError(dir, thrown)
      }
      return Promise.all(entries.map((entry) => entryOf(dir, entry)))
    },

    async readRange(path: AbsPath, offset: number, length: number): Promise<Uint8Array> {
      const start = checkedRangeArg(offset, 'A byte offset')
      const count = checkedRangeArg(length, 'A read length')

      if (count === 0) {
        const info = await statOrNull(path)
        if (info === null) throw FileAccessError.notFound(path)
        if (info.isDirectory) throw FileAccessError.notAFile(path)
        return new Uint8Array(0)
      }

      let handle: TauriFileHandle
      try {
        handle = await fs.open(path, { read: true })
      } catch (thrown) {
        throw await openError(path, thrown)
      }

      try {
        if (start > 0) await handle.seek(start, SEEK_START)
        const buffer = new Uint8Array(count)
        let filled = 0
        while (filled < count) {
          const read = await handle.read(buffer.subarray(filled))
          if (read === null || read === 0) break
          filled += read
        }
        return filled === count ? buffer : buffer.slice(0, filled)
      } catch (thrown) {
        throw toFileAccessError(path, thrown)
      } finally {
        await handle.close().catch(() => undefined)
      }
    },
  }
}
