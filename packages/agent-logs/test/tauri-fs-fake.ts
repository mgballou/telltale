/**
 * A stand-in for `@tauri-apps/plugin-fs` 2.7 over Node's disk, for tests.
 *
 * It answers the way the plugin does: errors are plain strings built as in
 * `tauri-plugin-fs` `src/commands.rs`, ending in Rust's `(os error N)` text,
 * and a path outside `scope` rejects with `forbidden path: <path>` before any
 * disk access. `style: 'windows'` swaps in Windows messages and codes.
 */

/* eslint-disable @typescript-eslint/only-throw-error -- the plugin rejects with plain strings, so the fake must too */

import { open as openFile, readdir, stat as fsStat } from 'node:fs/promises'
import { resolve, sep } from 'node:path'

import type { TauriDirEntry, TauriFileHandle, TauriFileInfo, TauriFsSubset } from '../src/tauri/file-access.js'

export interface FakeTauriFsOptions {
  /** Folders the scope opens. `undefined` opens everything. */
  readonly scope?: readonly string[]
  readonly style?: 'posix' | 'windows'
}

export interface FakeTauriFs extends TauriFsSubset {
  readonly calls: string[]
  readonly openHandles: () => number
  allow(folder: string): void
}

const POSIX: Readonly<Record<string, readonly [string, number]>> = {
  ENOENT: ['No such file or directory', 2],
  ENOTDIR: ['Not a directory', 20],
  EISDIR: ['Is a directory', 21],
  EACCES: ['Permission denied', 13],
}

const WINDOWS: Readonly<Record<string, readonly [string, number]>> = {
  ENOENT: ['The system cannot find the file specified.', 2],
  ENOTDIR: ['The directory name is invalid.', 267],
  EISDIR: ['Access is denied.', 5],
  EACCES: ['Access is denied.', 5],
}

function codeOf(thrown: unknown): string {
  return typeof thrown === 'object' && thrown !== null && 'code' in thrown && typeof thrown.code === 'string'
    ? thrown.code
    : 'EIO'
}

export function fakeTauriFs(options: FakeTauriFsOptions = {}): FakeTauriFs {
  const style = options.style ?? 'posix'
  const scope = options.scope === undefined ? null : options.scope.map((f) => resolve(f))
  const calls: string[] = []
  let open = 0

  const osText = (thrown: unknown, windowsCode?: string): string => {
    const table = style === 'windows' ? WINDOWS : POSIX
    const [text, n] = table[windowsCode ?? codeOf(thrown)] ?? ['Input/output error', 5]
    return `${text} (os error ${String(n)})`
  }

  const checkScope = (path: string): void => {
    if (scope === null) return
    const full = resolve(path)
    if (scope.some((folder) => full === folder || full.startsWith(folder + sep))) return
    throw `forbidden path: ${path}`
  }

  return {
    calls,
    openHandles: () => open,
    allow(folder: string) {
      scope?.push(resolve(folder))
    },

    async stat(path: string): Promise<TauriFileInfo> {
      calls.push(`stat ${path}`)
      checkScope(path)
      try {
        const info = await fsStat(path)
        return { isDirectory: info.isDirectory(), size: info.size, mtime: new Date(info.mtimeMs) }
      } catch (thrown) {
        // Windows reports a file's child as a missing path, not "not a directory".
        const code = style === 'windows' && codeOf(thrown) === 'ENOTDIR' ? 'ENOENT' : undefined
        throw `failed to get metadata of path: ${path} with error: ${osText(thrown, code)}`
      }
    },

    async readDir(path: string): Promise<readonly TauriDirEntry[]> {
      calls.push(`readDir ${path}`)
      checkScope(path)
      try {
        const entries = await readdir(path, { withFileTypes: true })
        return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory(), isSymlink: e.isSymbolicLink() }))
      } catch (thrown) {
        throw `failed to read directory at path: ${path} with error: ${osText(thrown)}`
      }
    },

    async open(path: string, flags: { readonly read: true }): Promise<TauriFileHandle> {
      calls.push(`open ${path} read=${String(flags.read)}`)
      checkScope(path)
      if (style === 'windows') {
        const info = await fsStat(path).catch(() => null)
        if (info?.isDirectory() === true) {
          throw `failed to open file at path: ${path} with error: ${osText(null, 'EISDIR')}`
        }
      }
      let file
      try {
        file = await openFile(path, 'r')
      } catch (thrown) {
        const code = style === 'windows' && codeOf(thrown) === 'ENOTDIR' ? 'ENOENT' : undefined
        throw `failed to open file at path: ${path} with error: ${osText(thrown, code)}`
      }
      open += 1
      let position = 0
      let closed = false
      return {
        async read(buffer: Uint8Array): Promise<number | null> {
          calls.push(`read ${String(buffer.byteLength)}`)
          if (closed) throw 'resource closed'
          try {
            // Like Rust's File::read: one call, at most 3 bytes short of a full
            // buffer, so the adapter's loop has to carry on.
            const want = buffer.byteLength > 8 ? buffer.byteLength - 3 : buffer.byteLength
            const { bytesRead } = await file.read(buffer, 0, want, position)
            position += bytesRead
            return bytesRead === 0 ? null : bytesRead
          } catch (thrown) {
            throw `failed to read bytes from file with error: ${osText(thrown)}`
          }
        },
        seek(offset: number, whence: 0): Promise<number> {
          calls.push(`seek ${String(offset)} ${String(whence)}`)
          position = offset
          return Promise.resolve(position)
        },
        async close(): Promise<void> {
          calls.push('close')
          if (closed) return
          closed = true
          open -= 1
          await file.close()
        },
      }
    },
  }
}
