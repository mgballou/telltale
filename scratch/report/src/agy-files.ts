import { agyHistoryCwds, agyLogPathOf, joinPath, readLines } from 'agent-logs'
import type { AbsPath, FileAccess, SessionId } from 'agent-logs'

/** `cwd` by session from `<agy root>/history.jsonl`; none when the file is missing. */
export async function readAgyHistory(
  files: FileAccess,
  agyRoot: AbsPath,
): Promise<ReadonlyMap<SessionId, AbsPath>> {
  const lines: string[] = []
  try {
    for await (const chunk of readLines(files, joinPath(agyRoot, 'history.jsonl'), 0)) {
      lines.push(...chunk.lines)
    }
  } catch {
    return new Map()
  }
  return agyHistoryCwds(lines)
}

/** `brain/<cid>/.system_generated/logs/transcript_full.jsonl` for each session folder that has one. */
export async function agyTranscripts(files: FileAccess, root: AbsPath): Promise<readonly AbsPath[]> {
  const brain = joinPath(root, 'brain')
  let entries
  try {
    entries = await files.list(brain)
  } catch {
    return []
  }
  const candidates = entries
    .filter((entry) => entry.isDirectory)
    .map((entry) => joinPath(brain, entry.name, '.system_generated', 'logs', 'transcript_full.jsonl'))
    .filter((path) => agyLogPathOf(path) !== null)
  const found: AbsPath[] = []
  for (const path of candidates) {
    const info = await files.stat(path).catch(() => null)
    if (info !== null && !info.isDirectory) found.push(path)
  }
  return found
}
