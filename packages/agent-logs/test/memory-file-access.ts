import { FileAccessError, InvalidQuantity } from '../src/errors.js'
import type { DirEntry, FileAccess, FileStat } from '../src/file-access.js'
import type { AbsPath, Instant } from '../src/primitives.js'
import { instant } from '../src/primitives.js'

export interface RecordedRead {
  readonly path: AbsPath
  readonly offset: number
  readonly length: number
}

interface StoredFile {
  bytes: Uint8Array
  mtimeMs: Instant
}

export interface MemoryFileAccess extends FileAccess {
  readonly reads: readonly RecordedRead[]
  put(path: AbsPath, content: string | Uint8Array, mtimeMs?: Instant): void
  append(path: AbsPath, content: string | Uint8Array, mtimeMs?: Instant): void
  mkdir(dir: AbsPath): void
  remove(path: AbsPath): void
}

const encoder = new TextEncoder()

function toBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === 'string' ? encoder.encode(content) : new Uint8Array(content)
}

function normalizePosix(path: string): string {
  const collapsed = path.replace(/\\/g, '/').replace(/\/+/g, '/')
  return collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed
}

function parentDirOf(normPath: string): string | null {
  if (normPath === '/') return null
  const slash = normPath.lastIndexOf('/')
  if (slash < 0) return null
  return slash === 0 ? '/' : normPath.slice(0, slash)
}

function checkedNonNegInt(value: number, what: string): number {
  if (!Number.isFinite(value)) throw InvalidQuantity.notFinite(what, value)
  if (!Number.isInteger(value)) throw InvalidQuantity.notInteger(what, value)
  if (value < 0) throw InvalidQuantity.negative(what, value)
  return value
}

/**
 * In-memory `FileAccess` for pure unit tests. Records every `readRange` call.
 */
export function memoryFileAccess(defaultMtime: Instant = instant(1_700_000_000_000)): MemoryFileAccess {
  const files = new Map<string, StoredFile>()
  const dirs = new Set<string>(['/'])
  const reads: RecordedRead[] = []

  const ensureParentDirs = (normPath: string): void => {
    let cur = parentDirOf(normPath)
    while (cur !== null && !dirs.has(cur)) {
      dirs.add(cur)
      cur = parentDirOf(cur)
    }
  }

  return {
    reads,

    put(path: AbsPath, content: string | Uint8Array, mtimeMs: Instant = defaultMtime): void {
      const key = normalizePosix(path)
      dirs.delete(key)
      ensureParentDirs(key)
      files.set(key, { bytes: toBytes(content), mtimeMs })
    },

    append(path: AbsPath, content: string | Uint8Array, mtimeMs: Instant = defaultMtime): void {
      const key = normalizePosix(path)
      const existing = files.get(key)
      if (existing === undefined) {
        this.put(path, content, mtimeMs)
        return
      }
      const extra = toBytes(content)
      const combined = new Uint8Array(existing.bytes.length + extra.length)
      combined.set(existing.bytes, 0)
      combined.set(extra, existing.bytes.length)
      existing.bytes = combined
      existing.mtimeMs = mtimeMs
    },

    mkdir(dir: AbsPath): void {
      const key = normalizePosix(dir)
      files.delete(key)
      dirs.add(key)
      ensureParentDirs(key)
    },

    remove(path: AbsPath): void {
      const key = normalizePosix(path)
      files.delete(key)
      dirs.delete(key)
    },

    stat(path: AbsPath): Promise<FileStat | null> {
      const key = normalizePosix(path)
      const file = files.get(key)
      if (file !== undefined) {
        return Promise.resolve({
          sizeBytes: file.bytes.length,
          mtimeMs: file.mtimeMs,
          isDirectory: false,
        })
      }
      if (dirs.has(key)) {
        return Promise.resolve({
          sizeBytes: 0,
          mtimeMs: defaultMtime,
          isDirectory: true,
        })
      }
      return Promise.resolve(null)
    },

    list(dir: AbsPath): Promise<readonly DirEntry[]> {
      const key = normalizePosix(dir)
      if (files.has(key)) return Promise.reject(FileAccessError.notADirectory(dir))
      if (!dirs.has(key)) return Promise.reject(FileAccessError.notFound(dir))

      const prefix = key === '/' ? '/' : `${key}/`
      const entries = new Map<string, DirEntry>()

      for (const d of dirs) {
        if (!d.startsWith(prefix) || d === key) continue
        const rest = d.slice(prefix.length)
        const name = rest.split('/')[0] ?? ''
        if (name.length > 0 && !entries.has(name)) {
          entries.set(name, { name, isDirectory: true })
        }
      }

      for (const f of files.keys()) {
        if (!f.startsWith(prefix)) continue
        const rest = f.slice(prefix.length)
        const slash = rest.indexOf('/')
        if (slash < 0) {
          entries.set(rest, { name: rest, isDirectory: false })
        } else {
          const dirName = rest.slice(0, slash)
          if (!entries.has(dirName)) {
            entries.set(dirName, { name: dirName, isDirectory: true })
          }
        }
      }

      return Promise.resolve([...entries.values()])
    },

    readRange(path: AbsPath, offset: number, length: number): Promise<Uint8Array> {
      const start = checkedNonNegInt(offset, 'A byte offset')
      const count = checkedNonNegInt(length, 'A read length')
      reads.push({ path, offset: start, length: count })

      const key = normalizePosix(path)
      if (dirs.has(key)) return Promise.reject(FileAccessError.notAFile(path))
      const file = files.get(key)
      if (file === undefined) return Promise.reject(FileAccessError.notFound(path))

      if (start >= file.bytes.length || count === 0) {
        return Promise.resolve(new Uint8Array(0))
      }
      const end = Math.min(file.bytes.length, start + count)
      return Promise.resolve(file.bytes.slice(start, end))
    },
  }
}
