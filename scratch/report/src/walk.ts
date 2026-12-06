import type { AbsPath, FileAccess } from 'agent-logs'
import { FileAccessError, joinPath } from 'agent-logs'

export interface WalkedFile {
  readonly path: AbsPath
  readonly relative: string
}

async function walkDir(
  files: FileAccess,
  dir: AbsPath,
  prefix: string,
): Promise<readonly WalkedFile[]> {
  let entries
  try {
    entries = await files.list(dir)
  } catch (thrown) {
    if (
      thrown instanceof FileAccessError &&
      (thrown.reason === 'not-found' ||
        thrown.reason === 'permission-denied' ||
        thrown.reason === 'not-a-directory')
    ) {
      return []
    }
    throw thrown
  }

  const found: WalkedFile[] = []
  for (const entry of entries) {
    const path = joinPath(dir, entry.name)
    const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory) {
      found.push(...(await walkDir(files, path, relative)))
    } else {
      found.push({ path, relative })
    }
  }
  return found
}

/** Walks every file under `root` through `files`, returning none when `root` is missing. */
export function walkFiles(files: FileAccess, root: AbsPath): Promise<readonly WalkedFile[]> {
  return walkDir(files, root, '')
}
