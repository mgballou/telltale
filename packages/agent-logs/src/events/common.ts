/**
 * Shared line-parsing outcome, runner classification, and unknown-key tallying.
 */

import { claudeLogPathOf } from '../claude-head.js'
import { codexLogPathOf } from '../codex-head.js'
import { MalformedLogLine } from '../errors.js'
import type { JsonRecord } from '../head.js'
import { isRecord } from '../head.js'
import type { AbsPath } from '../primitives.js'
import type { RunnerKind } from '../runner.js'
import { AGY_KNOWN_TYPES } from '../schema/agy.js'

/** Outcome of parsing one JSONL line. */
export type LineOutcome<E> =
  | { readonly kind: 'record'; readonly event: E }
  | { readonly kind: 'unknown'; readonly type: string }
  | { readonly kind: 'malformed'; readonly error: MalformedLogLine }
  | { readonly kind: 'blank' }

/** Snapshot of line, unknown-type, and unknown-key counts across parsed lines. */
export interface EventTallySnapshot {
  readonly lines: number
  readonly records: number
  readonly blanks: number
  readonly malformedLines: number
  readonly unknownTypes: ReadonlyMap<string, number>
  readonly unknownKeys: ReadonlyMap<string, number>
}

const bump = (map: Map<string, number>, key: string): void => {
  map.set(key, (map.get(key) ?? 0) + 1)
}

/** Counts line outcomes, unknown event types, and unknown keys per event type. */
export class EventTally {
  #lines = 0
  #records = 0
  #blanks = 0
  #malformedLines = 0
  readonly #unknownTypes = new Map<string, number>()
  readonly #unknownKeys = new Map<string, number>()

  recordBlank(): void {
    this.#lines += 1
    this.#blanks += 1
  }

  recordMalformed(): void {
    this.#lines += 1
    this.#malformedLines += 1
  }

  recordUnknownType(type: string): void {
    this.#lines += 1
    bump(this.#unknownTypes, type)
  }

  recordEvent(): void {
    this.#lines += 1
    this.#records += 1
  }

  /** Counts each key of `record` not present in `known`, prefixed with `eventType`. */
  checkKeys(record: JsonRecord, known: ReadonlySet<string>, eventType: string): void {
    for (const key of Object.keys(record)) {
      if (!known.has(key)) bump(this.#unknownKeys, `${eventType}.${key}`)
    }
  }

  snapshot(): EventTallySnapshot {
    return {
      lines: this.#lines,
      records: this.#records,
      blanks: this.#blanks,
      malformedLines: this.#malformedLines,
      unknownTypes: new Map(this.#unknownTypes),
      unknownKeys: new Map(this.#unknownKeys),
    }
  }
}

export type JsonLineEnvelope =
  | { readonly kind: 'blank' }
  | { readonly kind: 'malformed'; readonly error: MalformedLogLine }
  | { readonly kind: 'object'; readonly type: string; readonly record: JsonRecord }

/** Fast envelope check: blank, JSON parse, object check, and `type` extraction. */
export function parseJsonLineEnvelope(line: string, lineNumber: number): JsonLineEnvelope {
  if (line.trim().length === 0) return { kind: 'blank' }

  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return { kind: 'malformed', error: MalformedLogLine.unparseable(lineNumber) }
  }

  if (!isRecord(parsed)) {
    return { kind: 'malformed', error: MalformedLogLine.notAnObject(lineNumber) }
  }

  const rawType = parsed['type']
  if (typeof rawType !== 'string' || rawType.length === 0) {
    return { kind: 'malformed', error: MalformedLogLine.noKind(lineNumber) }
  }

  return { kind: 'object', type: rawType, record: parsed }
}

const AGY_TRANSCRIPT_PATH = /(?:^|\/)brain\/[^/]+\/\.system_generated\/logs\/transcript_full\.jsonl$/

const parseJsonObject = (text: string): JsonRecord | null => {
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Classifies a file by its path pattern and optional first line.
 * Returns `null` when the path is not a recognized session log file.
 */
export function runnerOfFile(path: AbsPath, firstLine: string | null): RunnerKind | null {
  const norm = path.replace(/\\/g, '/')
  const trimmedFirst = firstLine !== null && firstLine.trim().length > 0 ? firstLine : null

  if (AGY_TRANSCRIPT_PATH.test(norm)) {
    if (trimmedFirst === null) return 'agy'
    const obj = parseJsonObject(trimmedFirst)
    if (obj === null) return null
    const type = obj['type']
    return 'step_index' in obj || (typeof type === 'string' && AGY_KNOWN_TYPES.has(type)) ? 'agy' : null
  }

  if (codexLogPathOf(norm) !== null) {
    if (trimmedFirst === null) return 'codex'
    const obj = parseJsonObject(trimmedFirst)
    if (obj === null) return null
    const type = obj['type']
    return type === 'session_meta' || (typeof type === 'string' && isRecord(obj['payload']))
      ? 'codex'
      : null
  }

  if (!norm.endsWith('.jsonl') || norm.includes('/tool-results/')) return null
  const parts = norm.split('/')
  const fileName = parts.at(-1)
  if (
    fileName === undefined ||
    fileName === 'history.jsonl' ||
    fileName === 'transcript.jsonl' ||
    fileName === 'transcript_full.jsonl'
  ) {
    return null
  }

  const tail4 = parts.length >= 4 ? parts.slice(-4).join('/') : null
  const tail2 = parts.length >= 2 ? parts.slice(-2).join('/') : null
  const isClaudeSubAgent =
    tail4 !== null && parts.at(-2) === 'subagents' && claudeLogPathOf(tail4)?.kind === 'sub-agent'
  const isClaudeSession = tail2 !== null && claudeLogPathOf(tail2)?.kind === 'session'
  if (!isClaudeSubAgent && !isClaudeSession) return null

  if (trimmedFirst === null) return 'claude_code'
  const obj = parseJsonObject(trimmedFirst)
  if (obj === null) return null
  if ('step_index' in obj || isRecord(obj['payload'])) return null
  return typeof obj['type'] === 'string' || typeof obj['sessionId'] === 'string'
    ? 'claude_code'
    : null
}
