/**
 * Reads `conversation_summaries.db`, the SQLite file where Antigravity
 * (`agy`) keeps each session's folder and parent.
 *
 * Opens the file read-only through `node:sqlite`, so it needs no package and
 * never writes. The database runs in WAL mode, and a live `agy` may write to it
 * while this reads; a read-only open sees the last committed state.
 *
 * `node:sqlite` with `readOnly: true` opens it with no flag on Node 24.22 and
 * Node 22.22 (checked 30 Nov 2026; Node 22 prints an ExperimentalWarning).
 * Node 22.13, the floor in `engines`, was not tried.
 *
 * The pure half, which turns a row into a head, is `../agy-head.ts`. In the
 * app the same read is a Rust command.
 *
 * Written new.
 */

import { DatabaseSync } from 'node:sqlite'

import type { AgySummaryRow } from '../agy-head.js'
import { parseAgyWorkspaceUris } from '../agy-head.js'

/** The file's name under the `agy` root, `~/.gemini/antigravity-cli`. */
export const AGY_SUMMARIES_FILE = 'conversation_summaries.db'

/** The rows, or why there are none. */
export type AgySummaries =
  | {
      readonly kind: 'read'
      readonly rows: readonly AgySummaryRow[]
      /** Rows or values passed over, by reason. A row with bad `workspace_uris` is kept with none. */
      readonly skipped: ReadonlyMap<string, number>
    }
  | { readonly kind: 'unread'; readonly why: string }

const QUERY =
  'SELECT conversation_id, workspace_uris, parent_conversation_id, nesting_depth, agent_name ' +
  'FROM conversation_summaries ORDER BY conversation_id'

const reasonOf = (thrown: unknown): string =>
  thrown instanceof Error ? thrown.message : String(thrown)

/** Every row of `conversation_summaries` in the database at `dbPath`, opened read-only. */
export function readAgySummaries(dbPath: string): AgySummaries {
  let db: DatabaseSync
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch (thrown) {
    return { kind: 'unread', why: `cannot open ${dbPath}: ${reasonOf(thrown)}` }
  }
  try {
    const skipped = new Map<string, number>()
    const skip = (why: string): void => {
      skipped.set(why, (skipped.get(why) ?? 0) + 1)
    }
    const rows: AgySummaryRow[] = []
    for (const raw of db.prepare(QUERY).all()) {
      const row = rowOf(raw, skip)
      if (row !== null) rows.push(row)
    }
    return { kind: 'read', rows, skipped }
  } catch (thrown) {
    return { kind: 'unread', why: `cannot read ${dbPath}: ${reasonOf(thrown)}` }
  } finally {
    db.close()
  }
}

function rowOf(raw: Readonly<Record<string, unknown>>, skip: (why: string) => void): AgySummaryRow | null {
  const id = raw['conversation_id']
  if (typeof id !== 'string' || id.length === 0) {
    skip('conversation_id: not text')
    return null
  }

  const uriText = raw['workspace_uris']
  let workspaceUris: readonly string[] = []
  const parsed = typeof uriText === 'string' ? parseAgyWorkspaceUris(uriText) : null
  if (parsed === null) skip('workspace_uris: not a JSON list of strings')
  else workspaceUris = parsed

  const parent = raw['parent_conversation_id']
  if (typeof parent !== 'string') skip('parent_conversation_id: not text')

  const depth = raw['nesting_depth']
  const nestingDepth = typeof depth === 'number' ? depth : typeof depth === 'bigint' ? Number(depth) : -1
  if (nestingDepth < 0) skip('nesting_depth: not a number')

  const agent = raw['agent_name']
  if (typeof agent !== 'string') skip('agent_name: not text')

  return {
    conversationId: id,
    workspaceUris,
    parentConversationId: typeof parent === 'string' ? parent : '',
    nestingDepth,
    agentName: typeof agent === 'string' ? agent : '',
  }
}
