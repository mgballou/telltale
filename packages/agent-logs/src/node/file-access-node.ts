/**
 * Node filesystem implementation of `FileAccess`.
 */

import { open, readdir, stat as fsStat } from 'node:fs/promises'
import { join } from 'node:path'

import { FileAccessError, InvalidQuantity } from '../errors.js'
import type { DirEntry, FileAccess, FileStat } from '../file-access.js'
import type { AbsPath } from '../primitives.js'
import { instant } from '../primitives.js'

function errorCodeOf(thrown: unknown): string | null {
  if (typeof thrown !== 'object' || thrown === null || !('code' in thrown)) return null
  return typeof thrown.code === 'string' ? thrown.code : null
}

function errorMessageOf(thrown: unknown): string {
  return thrown instanceof Error ? thrown.message : String(thrown)
}

function checkedRangeArg(value: number, what: string): number {
  if (!Number.isFinite(value)) throw InvalidQuantity.notFinite(what, value)
  if (!Number.isInteger(value)) throw InvalidQuantity.notInteger(what, value)
  if (value < 0) throw InvalidQuantity.negative(what, value)
  return value
}

function toFileAccessError(path: AbsPath, thrown: unknown): FileAccessError {
  if (thrown instanceof FileAccessError) return thrown
  const code = errorCodeOf(thrown)
  switch (code) {
    case 'ENOENT':
      return FileAccessError.notFound(path)
    case 'EACCES':
    case 'EPERM':
      return FileAccessError.permissionDenied(path)
    case 'EISDIR':
      return FileAccessError.notAFile(path)
    case 'ENOTDIR':
      return FileAccessError.notADirectory(path)
    default:
      return FileAccessError.io(path, errorMessageOf(thrown))
  }
}

async function entryOf(dir: AbsPath, name: string, isDirectory: boolean, isSymlink: boolean): Promise<DirEntry> {
  if (!isSymlink) return { name, isDirectory }
  try {
    const info = await fsStat(join(dir, name))
    return { name, isDirectory: info.isDirectory() }
  } catch (thrown) {
    const code = errorCodeOf(thrown)
    // A broken link, or one that leads back to itself, holds nothing. Any other failure may hide a folder of logs.
    return { name, isDirectory: false, ...(code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' ? {} : { unresolved: true }) }
  }
}

/**
 * `FileAccess` backed by `node:fs/promises`.
 */
export function nodeFileAccess(): FileAccess {
  return {
    async stat(path: AbsPath): Promise<FileStat | null> {
      try {
        const info = await fsStat(path)
        return {
          sizeBytes: info.size,
          mtimeMs: instant(Math.round(info.mtimeMs)),
          isDirectory: info.isDirectory(),
        }
      } catch (thrown) {
        const code = errorCodeOf(thrown)
        if (code === 'ENOENT' || code === 'ENOTDIR') return null
        throw toFileAccessError(path, thrown)
      }
    },

    async list(dir: AbsPath): Promise<readonly DirEntry[]> {
      try {
        const entries = await readdir(dir, { withFileTypes: true })
        return await Promise.all(
          entries.map((entry) => entryOf(dir, entry.name, entry.isDirectory(), entry.isSymbolicLink())),
        )
      } catch (thrown) {
        throw toFileAccessError(dir, thrown)
      }
    },

    async readRange(path: AbsPath, offset: number, length: number): Promise<Uint8Array> {
      const start = checkedRangeArg(offset, 'A byte offset')
      const count = checkedRangeArg(length, 'A read length')
      try {
        const handle = await open(path, 'r')
        try {
          if (count === 0) {
            const info = await handle.stat()
            if (info.isDirectory()) throw FileAccessError.notAFile(path)
            return new Uint8Array(0)
          }
          const buffer = new Uint8Array(count)
          let filled = 0
          while (filled < count) {
            const { bytesRead } = await handle.read(buffer, filled, count - filled, start + filled)
            if (bytesRead === 0) break
            filled += bytesRead
          }
          return filled === count ? buffer : buffer.subarray(0, filled)
        } finally {
          await handle.close()
        }
      } catch (thrown) {
        const code = errorCodeOf(thrown)
        if (code === 'ENOTDIR') throw FileAccessError.notFound(path)
        throw toFileAccessError(path, thrown)
      }
    },
  }
}
