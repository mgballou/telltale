/**
 * The logs with the stored copies behind them: where an original is gone, its copy answers, at
 * the original's own path. A scan through this keeps a pruned run in the index without reading
 * it again, and `openRun` and `readStepDetail` read it as they read any other.
 *
 * An original that is there always answers, so a file that grew is read as it is now. Only a
 * missing file falls back: any other failure is passed on.
 */

import type { DirEntry, FileAccess, FileStat } from '../file-access.js'
import type { AbsPath } from '../primitives.js'
import { instant } from '../primitives.js'
import type { CopyStore } from './store.js'

export type StoredCopies = Pick<CopyStore, 'copyOf' | 'statCopyOf' | 'entriesIn' | 'readCopy'>

export function withStoredCopies(files: FileAccess, copies: StoredCopies): FileAccess {
  /** Each port reports a missing path its own way; a stat says whether it is gone. */
  const gone = async (path: AbsPath): Promise<boolean> => (await files.stat(path).catch(() => undefined)) === null

  return {
    async stat(path: AbsPath): Promise<FileStat | null> {
      const found = await files.stat(path)
      if (found !== null) return found
      return copies.statCopyOf(path) ?? (copies.entriesIn(path) === null ? null : { sizeBytes: 0, mtimeMs: instant(0), isDirectory: true, stored: true })
    },

    async list(dir: AbsPath): Promise<readonly DirEntry[]> {
      const stored = copies.entriesIn(dir)
      let live: readonly DirEntry[]
      try {
        live = await files.list(dir)
      } catch (thrown) {
        if (stored !== null && (await gone(dir))) return stored
        throw thrown
      }
      if (stored === null) return live
      const names = new Set(live.map((e) => e.name))
      return [...live, ...stored.filter((e) => !names.has(e.name))]
    },

    async readRange(path: AbsPath, offset: number, length: number): Promise<Uint8Array> {
      try {
        return await files.readRange(path, offset, length)
      } catch (thrown) {
        const copy = copies.copyOf(path)
        if (copy !== null && (await gone(path))) return copies.readCopy(copy, offset, length)
        throw thrown
      }
    },
  }
}
