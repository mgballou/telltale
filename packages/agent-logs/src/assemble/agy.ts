/**
 * Assembles one Antigravity (`agy`) run from its transcripts.
 *
 * An `agy` run is a top-level conversation and the sub-agents whose
 * `conversation_summaries.db` row names it as parent, or names one of those
 * (all at depth 1 on this PC; `agy-head.ts`). `agySessionFile` reads one transcript's head from its
 * row and first lines, and `assembleAgyRun` streams the root and then each
 * sub-agent, a line at a time, into a `RunAssembler`.
 *
 * Written new. Pure: every read goes through `FileAccess`;
 * the database rows come from the caller (`node/agy-head.ts` in Node).
 */

import type { AgyHistory, AgySummaryRow } from '../agy-head.js'
import { agyFoldersOf, agyLogPathOf, readAgyHeadFile } from '../agy-head.js'
import type { EventTally } from '../events/common.js'
import { parseAgyLine } from '../events/agy.js'
import type { FileAccess } from '../file-access.js'
import { readLines } from '../file-access.js'
import type { AbsPath, Instant, SessionId, SourceId } from '../primitives.js'
import type { RunAssemblerOptions, SessionFile } from './run-assembler.js'
import { RunAssembler } from './run-assembler.js'

export { agyStepFacts } from './agy-events.js'

/**
 * An `agy` transcript's head and file record, or `null` when `path` is not
 * named as a transcript is, its head could not be read, or the file is gone.
 * `rows` is `conversation_summaries.db` by id; `history` is `agyHistoryFolders`.
 */
export async function agySessionFile(
  files: FileAccess,
  path: AbsPath,
  rows: ReadonlyMap<string, AgySummaryRow>,
  history: AgyHistory,
  sourceId: SourceId,
  cachedAt: Instant,
): Promise<SessionFile | null> {
  const info = await files.stat(path)
  if (info === null || info.isDirectory) return null
  const id = agyLogPathOf(path)?.session
  if (id === undefined) return null
  const first = history.get(id)?.cwds[0]
  const head = await readAgyHeadFile(files, path, rows, first === undefined ? new Map() : new Map([[id, first]]))
  if (head.kind !== 'head') return null
  const folders = agyFoldersOf(rows.get(id) ?? null, history.get(id))
  return {
    head: head.head,
    file: {
      path,
      sourceId,
      runner: 'agy',
      sizeBytes: info.sizeBytes,
      mtimeMs: info.mtimeMs,
      byteOffset: 0,
      isSubAgentFile: head.head.lineage.kind === 'sub-agent',
      cwds: folders.cwds,
      hasUnreadCwd: folders.unread,
      metaBytes: 0,
      metaMtimeMs: null,
      metaDigest: null,
      copyDigest: null,
      scanDigest: null,
      malformedLineCount: 0,
      unknownEventCount: 0,
      cachedAt,
    },
  }
}

/** The run an `agy` transcript belongs to: its own id at the top, else its row's root. `null` when unknown. */
export function agyRunOf(session: Pick<SessionFile, 'head'>): SessionId | null {
  const lineage = session.head.lineage
  if (lineage.kind === 'root') return session.head.sessionId
  if (lineage.kind === 'sub-agent') return lineage.root.kind === 'read' ? lineage.root.value : null
  /* no row: nothing says it is a sub-agent, so it stands as its own run */
  return session.head.sessionId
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
      const outcome = parseAgyLine(line, lineNumber, tally)
      if (outcome.kind === 'record') assembler.addAgyEvent(session.head.sessionId, outcome.event)
    }
  }
  assembler.endFile(session.head.sessionId)
}

/**
 * Streams an `agy` run's root transcript, then each sub-agent's, into a new
 * `RunAssembler`, and returns it for `finish()` or `summarize()`.
 */
export async function assembleAgyRun(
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
