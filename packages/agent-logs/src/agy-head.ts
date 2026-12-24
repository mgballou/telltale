/**
 * The head of an Antigravity (`agy`) session.
 *
 * `agy` writes one transcript per session:
 *
 * ```
 * <agy root>/brain/<conversation uuid>/.system_generated/logs/transcript_full.jsonl
 * ```
 *
 * The transcript names neither the folder the session ran in nor the session
 * that spawned it. Both live in one row of `<agy root>/conversation_summaries.db`.
 * So an `agy` head is that row plus the
 * transcript's first lines, which give the start time and the model. The
 * database read is `./node/agy-head.ts` in Node and a Rust command in the app;
 * this file is the pure half.
 *
 * - `cwd` is `workspace_uris[0]` with `file://` stripped. The rest of the list
 *   stays on the row for worktree folding, and `agyFoldersOf` gives never-copy all of it.
 * - **With no row**, `cwd` comes from `history.jsonl`, and only from a line
 *   that names the session's `conversationId`. Otherwise it is absent. It is
 *   never read out of the prose in `content`.
 * - `agy` records no CLI version, so `cliVersion` is always absent.
 * - `created_at` has one-second precision. Sorting heads by start needs a
 *   second key; `compareAgyHeads` uses the session id.
 *
 * Written new; see `./head.ts` for what it follows.
 */

import type { NamedFolders } from './events/folders.js'
import type { FileAccess } from './file-access.js'
import type { Fact, HeadFile, HeadReader, HeadStop, JsonRecord, Lineage, SessionHead } from './head.js'
import {
  ABSENT,
  HEAD_BYTES,
  Tally,
  earlierOf,
  instantOfIso,
  isRecord,
  readFact,
  readHeadFile,
  readHeadLines,
  sessionIdOrNull,
} from './head.js'
import type { AbsPath, Instant, SessionId } from './primitives.js'
import { absPath, isAbsolutePath } from './primitives.js'
import { AGY_KNOWN_TYPES, AGY_LINE_KEYS } from './schema/agy.js'

/* ------------------------------------------------------------------- row -- */

/** One row of `conversation_summaries`, as much of it as a head reads. */
export interface AgySummaryRow {
  readonly conversationId: string
  /** `file://` URIs; `[0]` becomes `cwd`. */
  readonly workspaceUris: readonly string[]
  /** `''` for a top-level session. */
  readonly parentConversationId: string
  readonly nestingDepth: number
  readonly agentName: string
}

/**
 * The `workspace_uris` column, a JSON list of strings, as that list. `null`
 * when the text is not one.
 */
export function parseAgyWorkspaceUris(text: string): readonly string[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  const uris: string[] = []
  for (const item of parsed) {
    if (typeof item !== 'string') return null
    uris.push(item)
  }
  return uris
}

/** The rows by `conversationId`, as `readAgyHeadFile` takes them. */
export const agySummariesById = (
  rows: readonly AgySummaryRow[],
): ReadonlyMap<string, AgySummaryRow> => new Map(rows.map((row) => [row.conversationId, row]))

/** The root explicitly named by a complete, acyclic chain of summary rows. */
export function agyRootOf(rows: ReadonlyMap<string, AgySummaryRow>, id: SessionId): SessionId | null {
  const seen = new Set<string>()
  let at = id
  while (!seen.has(at)) {
    seen.add(at)
    const row = rows.get(at)
    if (row === undefined) return null
    if (row.parentConversationId === '') return row.nestingDepth === 0 ? at : null
    const parent = sessionIdOrNull(row.parentConversationId)
    if (parent === null) return null
    at = parent
  }
  return null
}

const WINDOWS_DRIVE = /^\/([A-Za-z]):(?:\/|$)/

/**
 * A `file://` URI as the absolute path it names, or `null` for anything else.
 *
 * - `file:///home/dev/my%20app` → `/home/dev/my app`
 * - `file:///c%3A/Users/dev/app` and `file:///C:/Users/dev/app` → `C:\Users\dev\app`
 * - `file://server/share/app` → `\\server\share\app`
 * - `file://localhost/home/dev` → `/home/dev`
 *
 * A Windows path keeps Windows separators and an upper-case drive letter, as
 * Claude Code and Codex record theirs, so the same folder folds into one
 * project whichever runner ran in it.
 */
export function pathOfFileUri(uri: string): AbsPath | null {
  if (!/^file:\/\//i.test(uri)) return null
  const rest = uri.slice('file://'.length)
  const slash = rest.indexOf('/')
  const host = slash < 0 ? rest : rest.slice(0, slash)
  const encoded = slash < 0 ? '/' : rest.slice(slash)
  if (/[?#]/.test(encoded)) return null

  let path: string
  try {
    path = decodeURIComponent(encoded)
  } catch {
    return null
  }
  if (path.includes('\0')) return null

  let result: string
  if (host === '' || host.toLowerCase() === 'localhost') {
    const drive = WINDOWS_DRIVE.exec(path)
    result =
      drive === null
        ? path
        : `${(drive[1] ?? '').toUpperCase()}:\\${path.slice(4).replace(/\//g, '\\')}`
  } else {
    result = `\\\\${host}${path.replace(/\//g, '\\')}`
  }
  if (result.length > 1 && /[\\/]$/.test(result) && !/^[A-Za-z]:\\$/.test(result)) {
    result = result.slice(0, -1)
  }
  return isAbsolutePath(result) ? absPath(result) : null
}

/* --------------------------------------------------------------- history -- */

/** By session, the folders `history.jsonl` names for it, the earliest `timestamp` first. */
export type AgyHistory = ReadonlyMap<SessionId, NamedFolders>

const SESSION_IDS = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi

/**
 * Every folder the lines of `<agy root>/history.jsonl` name for a session. Only lines that
 * name a `conversationId` count. A `workspace` that is no absolute path, and a broken line
 * that holds a session's id, mark that session `unread`.
 */
export function agyHistoryFolders(lines: Iterable<string>): AgyHistory {
  interface Named { readonly cwd: AbsPath; readonly at: number }
  const found = new Map<SessionId, { readonly named: Named[]; unread: boolean }>()
  const of = (id: SessionId): { readonly named: Named[]; unread: boolean } => {
    const held = found.get(id) ?? { named: [], unread: false }
    found.set(id, held)
    return held
  }
  for (const line of lines) {
    if (line.trim().length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      for (const [text] of line.matchAll(SESSION_IDS)) {
        const id = sessionIdOrNull(text)
        if (id !== null) of(id).unread = true
      }
      continue
    }
    if (!isRecord(parsed)) continue
    const id = sessionIdOrNull(parsed['conversationId'])
    const workspace = parsed['workspace']
    if (id === null || workspace === undefined || workspace === null || workspace === '') continue
    if (typeof workspace !== 'string' || !isAbsolutePath(workspace)) {
      of(id).unread = true
      continue
    }
    const stamp = parsed['timestamp']
    const at = typeof stamp === 'number' && Number.isFinite(stamp) ? stamp : Number.POSITIVE_INFINITY
    of(id).named.push({ cwd: absPath(workspace), at })
  }
  return new Map(
    [...found].map(([id, { named, unread }]) => {
      const inOrder = named.sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? -1 : 1))
      return [id, { cwds: [...new Set(inOrder.map((n) => n.cwd))], unread }]
    }),
  )
}

/** Each session's earliest folder: the head's `cwd` for a session with no database row. */
export const agyFirstCwds = (history: AgyHistory): ReadonlyMap<SessionId, AbsPath> =>
  new Map([...history].flatMap(([id, { cwds: [first] }]) => (first === undefined ? [] : [[id, first] as const])))

/** `agyFirstCwds` from the lines of `<agy root>/history.jsonl`. */
export const agyHistoryCwds = (lines: Iterable<string>): ReadonlyMap<SessionId, AbsPath> => agyFirstCwds(agyHistoryFolders(lines))

/**
 * Every folder an `agy` session names, its head's `cwd` first: all of its row's
 * `workspace_uris`, then those of `history.jsonl`. A row with no folder, or with a URI that is
 * not a path, leaves `unread` set: history alone cannot stand in for it.
 */
export function agyFoldersOf(row: AgySummaryRow | null, history: NamedFolders | undefined): NamedFolders {
  const paths = (row?.workspaceUris ?? []).map(pathOfFileUri)
  return {
    cwds: [...new Set([...paths.filter((path) => path !== null), ...(history?.cwds ?? [])])],
    unread: (row !== null && paths.length === 0) || paths.includes(null) || history?.unread === true,
  }
}

/* ----------------------------------------------------------------- paths -- */

export interface AgyLogPath { readonly session: SessionId }

const AGY_TRANSCRIPT =
  /(?:^|\/)brain\/([^/]+)\/\.system_generated\/logs\/transcript_full\.jsonl$/

/** `brain/<uuid>/.system_generated/logs/transcript_full.jsonl` → its session. `null` otherwise. */
export function agyLogPathOf(path: string): AgyLogPath | null {
  const folder = AGY_TRANSCRIPT.exec(path.replace(/\\/g, '/'))?.[1]
  const id = folder === undefined ? null : sessionIdOrNull(folder)
  return id === null ? null : { session: id }
}

/* ----------------------------------------------------------------- lines -- */

/** Where the head's `cwd` and lineage come from. */
export type AgyHeadSource =
  /** `rows` is every row, to follow a deeper sub-agent's parents up to its root. */
  | { readonly kind: 'row'; readonly row: AgySummaryRow; readonly rows: ReadonlyMap<string, AgySummaryRow> }
  /** No row; `cwd` from `history.jsonl` when it names this session. */
  | { readonly kind: 'no-row'; readonly historyCwd: AbsPath | null }

/** An `agy` head, a line at a time. */
export class AgyHeadReader implements HeadReader {
  readonly #session: SessionId
  readonly #source: AgyHeadSource
  readonly #tally = new Tally()
  readonly #cwd: Fact<AbsPath>
  readonly #lineage: Lineage
  #startedAt: Instant | null = null
  #model: Fact<string> = ABSENT

  constructor(session: SessionId, source: AgyHeadSource) {
    this.#session = session
    this.#source = source
    const placed = this.#placed()
    this.#cwd = placed.cwd
    this.#lineage = placed.lineage
  }

  push(line: string): boolean {
    if (this.#done()) return true
    const record = this.#tally.line(line)
    if (record !== null) this.#take(record)
    return this.#done()
  }

  finish(ended: 'end-of-input' | 'byte-limit'): SessionHead {
    const stop: HeadStop = this.#complete()
      ? 'complete'
      : this.#tally.full
        ? 'line-limit'
        : ended
    return {
      runner: 'agy',
      sessionId: this.#session,
      startedAt: this.#startedAt === null ? ABSENT : readFact(this.#startedAt),
      cwd: this.#cwd,
      model: this.#model,
      cliVersion: ABSENT,
      lineage: this.#lineage,
      stop,
      tally: this.#tally.snapshot(),
    }
  }

  #take(record: JsonRecord): void {
    const tally = this.#tally
    tally.keys(record, AGY_LINE_KEYS)

    const type = record['type']
    if (typeof type !== 'string') tally.skip('a line with no type')
    else if (!AGY_KNOWN_TYPES.has(type)) tally.unknownType(type)

    if ('created_at' in record) {
      const at = instantOfIso(record['created_at'])
      if (at === null) tally.skip('created_at: not ISO 8601')
      this.#startedAt = earlierOf(this.#startedAt, at)
    }

    const model = record['model']
    if (
      type === 'PLANNER_RESPONSE' &&
      this.#model.kind === 'absent' &&
      typeof model === 'string' &&
      model.length > 0
    ) {
      this.#model = readFact(model)
    }
  }

  /** `cwd` and lineage, from the row or, with none, from history. */
  #placed(): { readonly cwd: Fact<AbsPath>; readonly lineage: Lineage } {
    const source = this.#source
    if (source.kind === 'no-row') {
      return {
        cwd: source.historyCwd === null ? ABSENT : readFact(source.historyCwd),
        lineage: ABSENT,
      }
    }
    const row = source.row
    const tally = this.#tally
    if (row.conversationId !== this.#session) tally.skip('row: names another session')

    let cwd: Fact<AbsPath> = ABSENT
    const first = row.workspaceUris[0]
    if (first === undefined) tally.skip('workspace_uris: empty')
    else {
      const path = pathOfFileUri(first)
      if (path === null) tally.skip('workspace_uris[0]: not a file:// URI of an absolute path')
      else cwd = readFact(path)
    }
    return { cwd, lineage: this.#lineageOf(row, source.rows) }
  }

  /**
   * Root when the row names no parent at depth 0. A sub-agent at depth 1 was
   * spawned by the run's top-level session, so its parent is also its root; a deeper one's
   * root is found through its parents' rows, and is absent when those rows are not here.
   * On 30 Nov 2026 every sub-agent was at depth 1.
   */
  #lineageOf(row: AgySummaryRow, rows: ReadonlyMap<string, AgySummaryRow>): Lineage {
    const tally = this.#tally
    const depth = row.nestingDepth
    const parent = row.parentConversationId === '' ? null : sessionIdOrNull(row.parentConversationId)
    if (row.parentConversationId !== '' && parent === null) {
      tally.skip('parent_conversation_id: not an id')
    }
    if (parent === null && depth === 0 && row.parentConversationId === '') return { kind: 'root' }
    if (parent === this.#session) tally.skip('parent_conversation_id: names itself')

    const validDepth = Number.isInteger(depth) && depth >= 1
    if (!validDepth) tally.skip('nesting_depth: not 1 or more for a sub-agent')
    const above = parent !== null && rows.has(parent) ? agyRootOf(rows, parent) : depth === 1 ? parent : null
    return {
      kind: 'sub-agent',
      parent: parent === null ? ABSENT : readFact(parent),
      root: above === null || above === this.#session ? ABSENT : readFact(above),
      agentType: row.agentName.length > 0 ? readFact(row.agentName) : ABSENT,
      depth: validDepth ? readFact(depth) : ABSENT,
    }
  }

  #complete(): boolean {
    return this.#startedAt !== null && this.#model.kind === 'read'
  }

  #done(): boolean {
    return this.#complete() || this.#tally.full
  }
}

const sourceOf = (row: AgySummaryRow | null, historyCwd: AbsPath | null, rows: ReadonlyMap<string, AgySummaryRow>): AgyHeadSource =>
  row === null ? { kind: 'no-row', historyCwd } : { kind: 'row', row, rows }

/**
 * The head of an `agy` session from its database row and its transcript's
 * first lines. Reads at most `HEAD_LINES` lines. `historyCwd` is used only
 * when `row` is `null`. `rows`, every row by id, places a sub-agent below depth 1.
 */
export function readAgyHead(
  row: AgySummaryRow | null,
  lines: Iterable<string>,
  conversationId: SessionId,
  historyCwd: AbsPath | null = null,
  rows: ReadonlyMap<string, AgySummaryRow> = new Map(),
): SessionHead {
  return readHeadLines(lines, new AgyHeadReader(conversationId, sourceOf(row, historyCwd, rows)))
}

/**
 * The head of one `agy` transcript, read through `files`. `rows` is every row
 * of `conversation_summaries.db` by id; `history` is `agyHistoryCwds` of
 * `history.jsonl`.
 */
export async function readAgyHeadFile(
  files: FileAccess,
  path: AbsPath,
  rows: ReadonlyMap<string, AgySummaryRow>,
  history: ReadonlyMap<SessionId, AbsPath> = new Map(),
  budget: number = HEAD_BYTES,
): Promise<HeadFile> {
  const at = agyLogPathOf(path)
  if (at === null) return { kind: 'unread', why: `${path} is not named as an agy transcript is` }
  const row = rows.get(at.session) ?? null
  const source = sourceOf(row, history.get(at.session) ?? null, rows)
  return readHeadFile(files, path, new AgyHeadReader(at.session, source), budget)
}

/** Start time, then session id: `created_at` ties often at one-second precision. Absent starts sort last. */
export function compareAgyHeads(a: SessionHead, b: SessionHead): number {
  const ta = a.startedAt.kind === 'read' ? a.startedAt.value : Number.POSITIVE_INFINITY
  const tb = b.startedAt.kind === 'read' ? b.startedAt.value : Number.POSITIVE_INFINITY
  if (ta !== tb) return ta < tb ? -1 : 1
  return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0
}
