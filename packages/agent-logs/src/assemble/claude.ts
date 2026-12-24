/**
 * Assembles one Claude Code run from its files.
 *
 * `claudeSessionFile` reads a transcript's head and size, and
 * `assembleClaudeRun` streams the root file and then each sub-agent file,
 * a line at a time, into a `RunAssembler`. Neither holds a whole file.
 *
 * Written new. Pure: every read goes through `FileAccess`.
 */

import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

import { claudeLogPathOf, claudeMetaPathOf, readClaudeHeadFile } from '../claude-head.js'
import type { EventTally } from '../events/common.js'
import { parseClaudeLine } from '../events/claude.js'
import type { NamedFolders } from '../events/folders.js'
import { foldersOfText } from '../events/folders.js'
import type { FileAccess } from '../file-access.js'
import { readLines } from '../file-access.js'
import type { AbsPath, Instant, SourceId } from '../primitives.js'
import { joinPath } from '../primitives.js'
import { UNREAD_MTIME } from './run-assembler.js'
import type { RunAssemblerOptions, SessionFile } from './run-assembler.js'
import { RunAssembler } from './run-assembler.js'

export { claudeStepFacts, feedClaudeEvent } from './claude-events.js'

/**
 * A Claude Code transcript's head and file record, or `null` when `relative`
 * is not a transcript path, the head could not be read, or the file is gone.
 * `cachedAt` stamps the `LogFile`; the caller reads the clock.
 */
export async function claudeSessionFile(
  files: FileAccess,
  projectsRoot: AbsPath,
  relative: string,
  sourceId: SourceId,
  cachedAt: Instant,
): Promise<SessionFile | null> {
  const at = claudeLogPathOf(relative)
  if (at === null) return null
  const path = joinPath(projectsRoot, relative)
  const info = await files.stat(path)
  if (info === null || info.isDirectory) return null
  // The head read stats a sub-agent's meta file; its size is taken from that answer, with no second ask.
  const metaPath = claudeMetaPathOf(path)
  let metaBytes = 0
  let metaMtimeMs: Instant | null = null
  let metaDigest: string | null = null
  // The meta file is copied with the transcript, so a folder it names counts too. One that is
  // there stays `unread` until its whole text has been read.
  let metaFolders: NamedFolders = { cwds: [], unread: false }
  const watched: FileAccess = {
    async stat(asked) {
      if (asked !== metaPath) return files.stat(asked)
      const found = await files.stat(asked).catch((thrown: unknown) => {
        metaFolders = { cwds: [], unread: true }
        metaMtimeMs = UNREAD_MTIME
        throw thrown
      })
      if (found !== null && !found.isDirectory) {
        metaBytes = found.sizeBytes
        metaMtimeMs = found.mtimeMs
        metaFolders = { cwds: [], unread: true }
      }
      return found
    },
    list: (dir) => files.list(dir),
    async readRange(from, offset, length) {
      const bytes = await files.readRange(from, offset, length)
      if (from === metaPath && offset === 0 && bytes.length === metaBytes) {
        metaDigest = bytesToHex(sha256(bytes))
        metaFolders = foldersOfText(new TextDecoder('utf-8').decode(bytes))
      }
      return bytes
    },
  }
  const head = await readClaudeHeadFile(watched, projectsRoot, relative)
  if (head.kind !== 'head') return null
  return {
    head: head.head,
    file: {
      path,
      sourceId,
      runner: 'claude_code',
      sizeBytes: info.sizeBytes,
      mtimeMs: info.mtimeMs,
      byteOffset: 0,
      isSubAgentFile: at.kind === 'sub-agent',
      cwds: [...new Set([...(head.head.cwd.kind === 'read' ? [head.head.cwd.value] : []), ...metaFolders.cwds])],
      hasUnreadCwd: metaFolders.unread,
      metaBytes,
      metaMtimeMs,
      metaDigest,
      copyDigest: null,
      scanDigest: null,
      malformedLineCount: 0,
      unknownEventCount: 0,
      cachedAt,
    },
  }
}

async function feedFile(
  files: FileAccess,
  assembler: RunAssembler,
  session: SessionFile,
  tally: EventTally | undefined,
): Promise<void> {
  let lineNumber = 0
  for await (const chunk of readLines(files, session.file.path, 0)) {
    for (const line of chunk.lines) {
      lineNumber += 1
      const outcome = parseClaudeLine(line, lineNumber, tally)
      if (outcome.kind === 'record') assembler.addEvent(session.head.sessionId, outcome.event)
    }
  }
}

/**
 * Streams a Claude Code run's root file, then each sub-agent file, into a new
 * `RunAssembler`, and returns it for `finish()` (full mode) or `summarize()`.
 * A partly written last line is held back, as `readLines` does.
 */
export async function assembleClaudeRun(
  files: FileAccess,
  root: SessionFile,
  subAgents: readonly SessionFile[],
  options: RunAssemblerOptions,
  tally?: EventTally,
): Promise<RunAssembler> {
  const assembler = new RunAssembler(root, options)
  for (const sub of subAgents) assembler.addSession(sub)
  await feedFile(files, assembler, root, tally)
  for (const sub of subAgents) await feedFile(files, assembler, sub, tally)
  return assembler
}
