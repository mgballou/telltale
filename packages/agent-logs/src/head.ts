/**
 * The head of one session log: the few facts the scan index needs from the
 * start of a file, read without the rest of it.
 *
 * A head names the session, its runner, when it started, the folder it ran
 * in (`cwd`), its model, its CLI version, and, for a sub-agent, the session
 * that spawned it. The per-format readers are `./claude-head.ts` and
 * `./codex-head.ts` and `./agy-head.ts`. An `agy` transcript carries neither
 * `cwd` nor a parent, so its head also reads a row of
 * `conversation_summaries.db`.
 *
 * **At most `HEAD_LINES` lines, and never a guess.** A fact the lines read do
 * not hold is `absent`, a value the caller must handle, and is never filled in
 * from somewhere else. Above all, `cwd` is never rebuilt from the Claude folder
 * slug: slugs turn `-` and `/` into the same character and cut long paths
 * short with a hash.
 *
 * **Drift is counted, not thrown.** Both formats change between CLI versions.
 * A line that is not JSON, an event type or a key this has not seen, and a
 * value of the wrong shape each add to the head's `tally` and the read goes on.
 *
 * Pure: no Node API, no clock. The file reader is `./node/head-node.ts`.
 *
 * Written new. The
 * line bound is helm-core's `HEAD_LINES = 50`
 * (`helm-core/apps/cli/src/recall-index.ts`, `sessionHeadOf`), and keeping
 * a head that has no `cwd` follows Orrery's `head` in
 * `orrery/apps/cli/src/recall-index.ts` (core #240). No code was copied.
 */

import type { FileAccess } from './file-access.js'
import type { AbsPath, Instant, SessionId } from './primitives.js'
import { instant, sessionId } from './primitives.js'

/**
 * Enough lines to pass the summary, mode and snapshot records a log opens
 * with. On 27 Nov 2026, across 1,122 Claude Code and 781 Codex files on one
 * machine, `cwd` was always inside the first eight lines. The model comes
 * later: 112 of 414 top-level Claude Code files and 9 Codex files named none
 * in their first fifty, so their heads hold it as `absent`.
 */
export const HEAD_LINES = 50

/** How much of a file a head may read. */
export const HEAD_BYTES = 1024 * 1024

const HEAD_CHUNK_BYTES = 64 * 1024

export type { RunnerKind } from './runner.js'

/**
 * Every runner has a head. Claude Code's and Codex's come from their log
 * files; `agy`'s from a database row plus its transcript (`./agy-head.ts`).
 */
export type HeadRunner = 'claude_code' | 'codex' | 'agy'

/** A fact the head either read, or did not find in the lines it read. */
export type Fact<T> = Read<T> | Absent

export interface Read<T> { readonly kind: 'read'; readonly value: T }
export interface Absent { readonly kind: 'absent' }

export const ABSENT: Absent = { kind: 'absent' }
export const readFact = <T>(value: T): Read<T> => ({ kind: 'read', value })

/** The fact, or the first that was read. */
export const orFact = <T>(first: Fact<T>, second: Fact<T>): Fact<T> =>
  first.kind === 'read' ? first : second

/**
 * Where a session sits in its run.
 *
 * `parent` is the session that spawned this one. `root` is the top-level
 * session of the run, the one whose id becomes the `RunId`; for a sub-agent
 * spawned straight from the top it is the same as `parent`. Either may be
 * absent when a log marks itself a sub-agent and does not say whose. The
 * lineage itself is `absent` when the lines read hold no record that says
 * either way, as with a Codex rollout whose `session_meta` is missing.
 */
export type Lineage =
  | Absent
  | { readonly kind: 'root' }
  | {
      readonly kind: 'sub-agent'
      readonly parent: Fact<SessionId>
      readonly root: Fact<SessionId>
      /** Claude Code's `agentType`; Codex's `agent_role`, or the kind in `subagent.other`. */
      readonly agentType: Fact<string>
      /** 1 for a sub-agent of the top-level session, 2 for one of its sub-agents. */
      readonly depth: Fact<number>
    }

/**
 * Why the read stopped.
 *
 * - `complete`: every fact the reader looks for was found.
 * - `line-limit`: `HEAD_LINES` lines were read.
 * - `byte-limit`: the file reader's byte budget ran out first.
 * - `end-of-input`: the lines ran out.
 */
export type HeadStop = 'complete' | 'line-limit' | 'byte-limit' | 'end-of-input'

/** Every count is of the lines read, not of the file. */
export interface HeadTally {
  readonly lines: number
  /** Lines that were not JSON, or were JSON but not an object. */
  readonly malformedLines: number
  /** Event types this reader does not know, by name. */
  readonly unknownTypes: ReadonlyMap<string, number>
  /** Keys this reader does not know, by name; nested ones carry a prefix. */
  readonly unknownKeys: ReadonlyMap<string, number>
  /** Values passed over, by reason: a relative `cwd`, a bad timestamp, a second `session_meta`. */
  readonly skipped: ReadonlyMap<string, number>
}

export interface SessionHead {
  readonly runner: HeadRunner
  /** From the file's path, or from the log when the format records it there. */
  readonly sessionId: SessionId
  /** The earliest timestamp in the lines read. The full parse may find an earlier one. */
  readonly startedAt: Fact<Instant>
  readonly cwd: Fact<AbsPath>
  /** The first model that answered, as the log names it. */
  readonly model: Fact<string>
  readonly cliVersion: Fact<string>
  readonly lineage: Lineage
  readonly stop: HeadStop
  readonly tally: HeadTally
}

/**
 * One format's head, read a line at a time so the file reader can stop as
 * soon as it has enough. `push` answers whether to stop: true once every fact
 * is in or `HEAD_LINES` lines have been pushed. A line pushed after that is
 * ignored.
 */
export interface HeadReader {
  push(line: string): boolean
  /** The head so far. `ended` is why the input stopped, when the reader did not stop it. */
  finish(ended: 'end-of-input' | 'byte-limit'): SessionHead
}

/** A head from lines already in hand. Reads no more than `HEAD_LINES` of them. */
export function readHeadLines(lines: Iterable<string>, reader: HeadReader): SessionHead {
  for (const line of lines) {
    if (reader.push(line)) break
  }
  return reader.finish('end-of-input')
}

/** A head, or why there is none: a path that is not a log of this kind, or a file that could not be read. */
export type HeadFile =
  | { readonly kind: 'head'; readonly head: SessionHead }
  | { readonly kind: 'unread'; readonly why: string }

const reasonOf = (thrown: unknown): string =>
  thrown instanceof Error ? thrown.message : String(thrown)

/** Feeds the start of `path` to `reader` through `files`, a line at a time, until it has enough. */
export async function readHeadFile(
  files: FileAccess,
  path: AbsPath,
  reader: HeadReader,
  budget: number = HEAD_BYTES,
): Promise<HeadFile> {
  try {
    const decoder = new TextDecoder('utf-8')
    let offset = 0
    let pending = ''

    while (offset < budget) {
      const toRead = Math.min(HEAD_CHUNK_BYTES, budget - offset)
      const bytes = await files.readRange(path, offset, toRead)
      if (bytes.length === 0) return { kind: 'head', head: reader.finish('end-of-input') }
      offset += bytes.length
      pending += decoder.decode(bytes, { stream: true })

      let start = 0
      for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n', start)) {
        const stop = reader.push(pending.slice(start, end))
        start = end + 1
        if (stop) return { kind: 'head', head: reader.finish('end-of-input') }
      }
      pending = pending.slice(start)

      if (bytes.length < toRead) return { kind: 'head', head: reader.finish('end-of-input') }
    }
    return { kind: 'head', head: reader.finish('byte-limit') }
  } catch (thrown) {
    return { kind: 'unread', why: `cannot read ${path}: ${reasonOf(thrown)}` }
  }
}

/* ---------------------------------------------------------------- shared -- */

export type JsonRecord = Readonly<Record<string, unknown>>

export const isRecord = (v: unknown): v is JsonRecord =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

export const isIdentifier = (s: string): boolean => s.length > 0 && s.trim() === s

/** A session id from a log or a path, or `null` for one `sessionId` would refuse. */
export const sessionIdOrNull = (s: unknown): SessionId | null =>
  typeof s === 'string' && isIdentifier(s) ? sessionId(s) : null

const ISO_DATE = /^\d{4}-\d\d-\d\dT\d\d:\d\d/

/** An ISO 8601 timestamp as an `Instant`, or `null`. Other date formats are refused. */
export function instantOfIso(value: unknown): Instant | null {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return null
  const ms = Date.parse(value)
  return Number.isInteger(ms) ? instant(ms) : null
}

/**
 * The counting half that every reader shares: lines, malformed lines, unknown
 * names and skipped values, and the line cap.
 */
export class Tally {
  #lines = 0
  #malformed = 0
  readonly #types = new Map<string, number>()
  readonly #keys = new Map<string, number>()
  readonly #skipped = new Map<string, number>()

  get lines(): number {
    return this.#lines
  }

  get full(): boolean {
    return this.#lines >= HEAD_LINES
  }

  /**
   * Counts the line and parses it: the record, or `null` for a blank, malformed
   * or capped line. A blank line counts toward the cap and is not malformed.
   */
  line(line: string): JsonRecord | null {
    if (this.full) return null
    this.#lines += 1
    if (line.trim().length === 0) return null

    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      this.#malformed += 1
      return null
    }
    if (!isRecord(parsed)) {
      this.#malformed += 1
      return null
    }
    return parsed
  }

  unknownType(name: string): void {
    bump(this.#types, name)
  }

  skip(reason: string): void {
    bump(this.#skipped, reason)
  }

  unknownKey(name: string): void {
    bump(this.#keys, name)
  }

  /** Counts each key of `record` that is not in `known`, under `prefix` if given. */
  keys(record: JsonRecord, known: ReadonlySet<string>, prefix = ''): void {
    for (const key of Object.keys(record)) {
      if (!known.has(key)) this.unknownKey(`${prefix}${key}`)
    }
  }

  snapshot(): HeadTally {
    return {
      lines: this.#lines,
      malformedLines: this.#malformed,
      unknownTypes: new Map(this.#types),
      unknownKeys: new Map(this.#keys),
      skipped: new Map(this.#skipped),
    }
  }
}

const bump = (counts: Map<string, number>, name: string): void => {
  counts.set(name, (counts.get(name) ?? 0) + 1)
}

/** The earlier instant, either of which may be missing. */
export const earlierOf = (held: Instant | null, next: Instant | null): Instant | null =>
  held === null ? next : next === null || held <= next ? held : next
