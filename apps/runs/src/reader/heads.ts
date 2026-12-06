// Reads the head of every log file in one source folder through a `FileAccess`.
//
// The same walk and the same file rules as `scratch/report/src/main.ts` (`scanClaude`,
// `scanCodex`, `scanAgy`) and `scratch/report/src/walk.ts`, so the app's counts can be held
// to the scratch report's on the same folders. Two changes: folders are listed
// several at a time, since each listing is a round trip to Rust, and a folder that cannot
// be listed at the top is an error, not an empty source. The reader's scan replaces this.

import { claudeLogPathOf, codexLogPathOf, FileAccessError, joinPath, readClaudeHeadFile, readCodexHeadFile } from 'agent-logs'
import type { AbsPath, FileAccess, HeadFile } from 'agent-logs'

export type SourceRunner = 'claude_code' | 'codex' | 'agy'

export interface SourceFolder {
  readonly path: AbsPath
  readonly runner: SourceRunner
}

export interface FolderHeads {
  /** Log files found: the scratch report's `log_files`. */
  readonly files: number
  readonly headsRead: number
  readonly headsUnread: number
  readonly subAgentHeads: number
  readonly elapsedMs: number
}

export interface HeadProgress {
  readonly found: number
  readonly done: number
}

interface WalkedFile {
  readonly path: AbsPath
  readonly relative: string
}

const PARALLEL = 16

function skippable(thrown: unknown): boolean {
  return (
    thrown instanceof FileAccessError &&
    (thrown.reason === 'not-found' || thrown.reason === 'permission-denied' || thrown.reason === 'not-a-directory')
  )
}

/** Runs `fn` over `items`, at most `limit` at a time, keeping order. */
async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  const queue = items.entries()
  const worker = async (): Promise<void> => {
    // The workers share one iterator, so each item goes to exactly one of them.
    for (const [index, item] of queue) results[index] = await fn(item)
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/** A gate that lets at most `limit` calls run at once, however deep the caller recurses. */
function gate(limit: number): <R>(fn: () => Promise<R>) => Promise<R> {
  let running = 0
  const waiting: (() => void)[] = []
  return async <R>(fn: () => Promise<R>): Promise<R> => {
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve))
    running += 1
    try {
      return await fn()
    } finally {
      running -= 1
      waiting.shift()?.()
    }
  }
}

/** Every file under `root`. The root must list; a folder below it that fails is skipped, as the scratch report does. */
export async function walkFolder(files: FileAccess, root: AbsPath): Promise<readonly WalkedFile[]> {
  const found: WalkedFile[] = []
  const listing = gate(PARALLEL)
  const walk = async (dir: AbsPath, prefix: string, atRoot: boolean): Promise<void> => {
    let entries
    try {
      entries = await listing(() => files.list(dir))
    } catch (thrown) {
      if (!atRoot && skippable(thrown)) return
      throw thrown
    }
    const subfolders: [AbsPath, string][] = []
    for (const entry of entries) {
      const path = joinPath(dir, entry.name)
      const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory) subfolders.push([path, relative])
      else found.push({ path, relative })
    }
    // The gate bounds the listings, so every subfolder can start at once without a pool per level.
    await Promise.all(subfolders.map(([path, relative]) => walk(path, relative, false)))
  }
  await walk(root, '', true)
  return found
}

function tally(results: readonly HeadFile[], elapsedMs: number): FolderHeads {
  let headsRead = 0
  let subAgentHeads = 0
  for (const result of results) {
    if (result.kind !== 'head') continue
    headsRead += 1
    if (result.head.lineage.kind === 'sub-agent') subAgentHeads += 1
  }
  return { files: results.length, headsRead, headsUnread: results.length - headsRead, subAgentHeads, elapsedMs }
}

/** Reads the head of every log file in `folder`, reporting progress as it goes. */
export async function readFolderHeads(
  files: FileAccess,
  folder: SourceFolder,
  now: () => number,
  onProgress: (progress: HeadProgress) => void = () => undefined,
): Promise<FolderHeads> {
  const start = now()
  const walked = await walkFolder(files, folder.path)

  if (folder.runner === 'agy') {
    // As the scratch report does, count agy's `.jsonl` files only.
    const count = walked.filter((entry) => entry.path.endsWith('.jsonl')).length
    onProgress({ found: count, done: count })
    return { files: count, headsRead: 0, headsUnread: 0, subAgentHeads: 0, elapsedMs: now() - start }
  }

  const read: (entry: WalkedFile) => Promise<HeadFile> =
    folder.runner === 'claude_code'
      ? (entry) => readClaudeHeadFile(files, folder.path, entry.relative)
      : (entry) => readCodexHeadFile(files, entry.path)
  const logs = walked.filter((entry) =>
    folder.runner === 'claude_code' ? claudeLogPathOf(entry.relative) !== null : codexLogPathOf(entry.path) !== null,
  )

  let done = 0
  onProgress({ found: logs.length, done })
  const results = await mapLimited(logs, PARALLEL, async (entry) => {
    const result = await read(entry)
    done += 1
    if (done % 50 === 0 || done === logs.length) onProgress({ found: logs.length, done })
    return result
  })
  return tally(results, now() - start)
}
