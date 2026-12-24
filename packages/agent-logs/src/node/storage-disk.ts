/**
 * Node filesystem implementation of `StorageDisk`.
 */

import { appendFile, lstat, mkdir, open, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises'

import type { AbsPath } from '../primitives.js'
import type { DiskEntry, StorageDisk } from '../storage/disk.js'

const codeOf = (thrown: unknown): unknown => (typeof thrown === 'object' && thrown !== null && 'code' in thrown ? thrown.code : null)

/** Runs `step`; a failure with one of `codes` answers `otherwise`. */
async function unless<T>(codes: readonly string[], otherwise: T, step: () => Promise<T>): Promise<T> {
  try {
    return await step()
  } catch (thrown) {
    const code = codeOf(thrown)
    if (typeof code === 'string' && codes.includes(code)) return otherwise
    throw thrown
  }
}

export function nodeStorageDisk(): StorageDisk {
  return {
    entry: (path: AbsPath) =>
      unless<DiskEntry | null>(['ENOENT', 'ENOTDIR'], null, async () => {
        const info = await lstat(path)
        const kind = info.isSymbolicLink() ? 'link' : info.isDirectory() ? 'directory' : info.isFile() ? 'file' : 'other'
        return { kind, sizeBytes: info.size }
      }),
    names: (dir) => unless<readonly string[]>(['ENOENT'], [], () => readdir(dir)),
    async makeRoot(dir) {
      await mkdir(dir, { recursive: true })
    },
    makeDir: (dir) => unless(['EEXIST'], undefined, () => mkdir(dir)),
    create: (path, bytes) => writeFile(path, bytes, { flag: 'wx' }),
    append: (path, bytes) => appendFile(path, bytes),
    async readRange(path, offset, length) {
      const handle = await open(path, 'r')
      try {
        const buffer = new Uint8Array(length)
        let filled = 0
        while (filled < length) {
          const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled)
          if (bytesRead === 0) break
          filled += bytesRead
        }
        return buffer.subarray(0, filled)
      } finally {
        await handle.close()
      }
    },
    rename: (from, to) => rename(from, to),
    removeFile: (path) => unless(['ENOENT'], undefined, () => unlink(path)),
    removeEmptyDir: (dir) => unless(['ENOENT', 'ENOTEMPTY', 'EEXIST'], undefined, () => rmdir(dir)),
  }
}
