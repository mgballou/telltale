/**
 * Assembles one Codex run from its rollouts.
 *
 * A Codex run is a top-level rollout and every sub-agent rollout whose first
 * `session_meta` names it in `payload.session_id`; no walk up the parents is
 * needed. `codexSessionFile` reads one
 * rollout's head and size, and `assembleCodexRun` streams the root and then
 * each sub-agent, a line at a time, into a `RunAssembler`.
 *
 * Written new. Pure: every read goes through `FileAccess`.
 */

import { readCodexHeadFile } from '../codex-head.js'
import type { EventTally } from '../events/common.js'
import { parseCodexLine } from '../events/codex.js'
import type { FileAccess } from '../file-access.js'
import { readLines } from '../file-access.js'
import type { AbsPath, Instant, SessionId, SourceId } from '../primitives.js'
import type { RunAssemblerOptions, SessionFile } from './run-assembler.js'
import { RunAssembler } from './run-assembler.js'

export { codexTokenSums } from './codex-events.js'
export { codexStepFacts } from './codex-facts.js'

/**
 * A Codex rollout's head and file record, or `null` when `path` is not named
 * as a rollout is, its head could not be read, or the file is gone.
 */
export async function codexSessionFile(
  files: FileAccess,
  path: AbsPath,
  sourceId: SourceId,
  cachedAt: Instant,
): Promise<SessionFile | null> {
  const info = await files.stat(path)
  if (info === null || info.isDirectory) return null
  const head = await readCodexHeadFile(files, path)
  if (head.kind !== 'head') return null
  return {
    head: head.head,
    file: {
      path,
      sourceId,
      runner: 'codex',
      sizeBytes: info.sizeBytes,
      mtimeMs: info.mtimeMs,
      byteOffset: 0,
      isSubAgentFile: head.head.lineage.kind === 'sub-agent',
      cwds: head.head.cwd.kind === 'read' ? [head.head.cwd.value] : [],
      hasUnreadCwd: false,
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

/** The run a Codex rollout belongs to: its own id at the top, else `payload.session_id`. */
export function codexRunOf(session: SessionFile): SessionId | null {
  const lineage = session.head.lineage
  if (lineage.kind !== 'sub-agent') return session.head.sessionId
  return lineage.root.kind === 'read' ? lineage.root.value : null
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
      const outcome = parseCodexLine(line, lineNumber, tally)
      if (outcome.kind === 'record') assembler.addCodexEvent(session.head.sessionId, outcome.event)
    }
  }
  assembler.endFile(session.head.sessionId)
}

/**
 * Streams a Codex run's root rollout, then each sub-agent rollout, into a new
 * `RunAssembler`, and returns it for `finish()` or `summarize()`.
 */
export async function assembleCodexRun(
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
