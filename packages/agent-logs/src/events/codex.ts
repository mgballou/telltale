/**
 * Typed line parser for Codex rollout JSONL logs.
 *
 * Built on `codex-sessions.ts` (`codexLimitsOf`, `limitExceeded`) and
 * `head.ts` (`instantOfIso`, `isRecord`), validated at the boundary by Zod 4
 * loose schemas in `src/schema/codex.ts`.
 */

import type { CodexLimits } from '../codex-sessions.js'
import { codexLimitsOf, limitExceeded } from '../codex-sessions.js'
import { MalformedLogLine } from '../errors.js'
import type { JsonRecord } from '../head.js'
import { instantOfIso, isRecord } from '../head.js'
import type { AbsPath, Instant } from '../primitives.js'
import { absPath, isAbsolutePath } from '../primitives.js'
import type {
  CodexMessageBlockParsed,
  CodexTokenUsageBlockParsed,
} from '../schema/codex.js'
import {
  CODEX_KNOWN_TYPES,
  CODEX_SESSION_META_KEYS,
  CODEX_TOOL_CALL_TYPES,
  CODEX_TOOL_OUTPUT_TYPES,
  CODEX_TOP_KEYS,
  CODEX_TURN_CONTEXT_KEYS,
  CodexEventItemCompletedPayloadSchema,
  CodexEventItemCompletedSchema,
  CodexEventTaskCompletePayloadSchema,
  CodexEventTaskCompleteSchema,
  CodexEventTaskStartedPayloadSchema,
  CodexEventTaskStartedSchema,
  CodexEventTokenCountPayloadSchema,
  CodexEventTokenCountSchema,
  CodexResponseMessagePayloadSchema,
  CodexResponseMessageSchema,
  CodexResponseToolCallPayloadSchema,
  CodexResponseToolCallSchema,
  CodexResponseToolOutputPayloadSchema,
  CodexResponseToolOutputSchema,
  CodexSessionMetaSchema,
  CodexTokenUsageRecordPayloadSchema,
  CodexTokenUsageRecordSchema,
  CodexTurnContextSchema,
} from '../schema/codex.js'
import type { EventTally, LineOutcome } from './common.js'
import { parseJsonLineEnvelope } from './common.js'

export type CodexToolCallType =
  | 'function_call'
  | 'custom_tool_call'
  | 'mcp_tool_call'
  | 'web_search_call'

export type CodexToolOutputType =
  | 'function_call_output'
  | 'custom_tool_call_output'
  | 'mcp_tool_call_output'

/** Raw Codex token counts; `inputTokens` still includes `cachedInputTokens`. */
export interface CodexRawTokenUsage {
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly cacheWriteInputTokens: number
  readonly outputTokens: number
  readonly reasoningOutputTokens: number
  readonly totalTokens: number
}

/** One Codex line's event, without the envelope's `ordinal`. */
export type CodexEventBody =
  | {
      readonly kind: 'session_meta'
      readonly timestamp: Instant | null
      readonly id: string | null
      readonly sessionId: string | null
      readonly metaTimestamp: Instant | null
      readonly cwd: AbsPath | null
      readonly cliVersion: string | null
      readonly originator: string | null
      readonly parentThreadId: string | null
      readonly forkedFromId: string | null
      readonly agentRole: string | null
      readonly agentDepth: number | null
      readonly isSubAgent: boolean
      readonly modelProvider: string | null
      /** `agent_path`, top-level or under `thread_spawn`; its last segment is the spawn's `task_name`. */
      readonly agentPath: string | null
      /** In a fork, lines with a lower `ordinal` are the parent's history, copied. */
      readonly historyStartOrdinal: number | null
    }
  | {
      readonly kind: 'turn_context'
      readonly timestamp: Instant | null
      readonly turnId: string | null
      readonly rootTurnId: string | null
      readonly cwd: AbsPath | null
      readonly model: string | null
      readonly effort: string | null
    }
  | {
      readonly kind: 'token_usage_record'
      readonly timestamp: Instant | null
      readonly sessionId: string | null
      readonly turnId: string | null
      readonly responseId: string | null
      readonly usage: CodexRawTokenUsage | null
      readonly turnTokenUsage: CodexRawTokenUsage | null
      readonly threadTokenUsage: CodexRawTokenUsage | null
    }
  | {
      readonly kind: 'response_message'
      readonly timestamp: Instant | null
      readonly id: string | null
      readonly role: string
      readonly text: string | null
    }
  | {
      readonly kind: 'tool_call'
      readonly timestamp: Instant | null
      readonly payloadType: CodexToolCallType
      readonly callId: string | null
      readonly id: string | null
      readonly name: string
      readonly arguments: string | Readonly<Record<string, unknown>> | null
      readonly status: string | null
      readonly server: string | null
    }
  | {
      readonly kind: 'tool_output'
      readonly timestamp: Instant | null
      readonly payloadType: CodexToolOutputType
      readonly callId: string | null
      readonly id: string | null
      readonly output: unknown
      readonly isError: boolean
    }
  | {
      readonly kind: 'token_count'
      readonly timestamp: Instant | null
      readonly totalTokenUsage: CodexRawTokenUsage | null
      readonly lastTokenUsage: CodexRawTokenUsage | null
      readonly modelContextWindow: number | null
      readonly rateLimits: CodexLimits | null
      readonly limitId: string | null
    }
  | {
      readonly kind: 'task_started'
      readonly timestamp: Instant | null
      readonly turnId: string | null
      readonly startedAt: number | null
    }
  | {
      readonly kind: 'task_complete'
      readonly timestamp: Instant | null
      readonly turnId: string | null
      readonly lastAgentMessage: string | null
      readonly startedAt: number | null
      readonly completedAt: number | null
      readonly durationMs: number | null
      readonly limitExceeded: boolean
    }
  | {
      readonly kind: 'item_completed'
      readonly timestamp: Instant | null
      readonly turnId: string | null
      readonly startedAtMs: number | null
      readonly completedAtMs: number | null
      readonly item: unknown
    }
  | {
      readonly kind: 'other'
      readonly timestamp: Instant | null
      readonly type: string
    }

/**
 * A typed Codex event with its line's `ordinal`. The assembler needs the
 * ordinal to pass over a fork's copied history (`historyStartOrdinal`).
 */
export type CodexLogEvent = CodexEventBody & { readonly ordinal: number | null }

const TOKEN_USAGE_KEYS = new Set(Object.keys(CodexTokenUsageRecordPayloadSchema.shape))
const RESPONSE_MESSAGE_KEYS = new Set(Object.keys(CodexResponseMessagePayloadSchema.shape))
const TOOL_CALL_KEYS = new Set(Object.keys(CodexResponseToolCallPayloadSchema.shape))
const TOOL_OUTPUT_KEYS = new Set(Object.keys(CodexResponseToolOutputPayloadSchema.shape))
const TOKEN_COUNT_KEYS = new Set(Object.keys(CodexEventTokenCountPayloadSchema.shape))
const TASK_STARTED_KEYS = new Set(Object.keys(CodexEventTaskStartedPayloadSchema.shape))
const TASK_COMPLETE_KEYS = new Set(Object.keys(CodexEventTaskCompletePayloadSchema.shape))
const ITEM_COMPLETED_KEYS = new Set(Object.keys(CodexEventItemCompletedPayloadSchema.shape))

const nonEmpty = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

const finiteOrZero = (value: number | null | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0

const finiteOrNull = (value: number | null | undefined): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

const absPathOrNull = (value: unknown): AbsPath | null =>
  typeof value === 'string' && isAbsolutePath(value) ? absPath(value) : null

function rawUsageOf(block: CodexTokenUsageBlockParsed | null | undefined): CodexRawTokenUsage | null {
  if (block === null || block === undefined) return null
  return {
    inputTokens: finiteOrZero(block.input_tokens),
    cachedInputTokens: finiteOrZero(block.cached_input_tokens),
    cacheWriteInputTokens: finiteOrZero(block.cache_write_input_tokens),
    outputTokens: finiteOrZero(block.output_tokens),
    reasoningOutputTokens: finiteOrZero(block.reasoning_output_tokens),
    totalTokens: finiteOrZero(block.total_tokens),
  }
}

function messageTextOf(
  content: string | readonly (string | CodexMessageBlockParsed)[] | null | undefined,
): string | null {
  if (content === null || content === undefined) return null
  if (typeof content === 'string') return content
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') parts.push(item)
    else if (typeof item.text === 'string') parts.push(item.text)
  }
  return parts.length > 0 ? parts.join('\n') : null
}

function checkPayloadKeys(
  tally: EventTally | undefined,
  record: JsonRecord,
  knownPayloadKeys: ReadonlySet<string>,
  eventType: string,
): void {
  if (tally === undefined) return
  tally.checkKeys(record, CODEX_TOP_KEYS, eventType)
  const payload = record['payload']
  if (isRecord(payload)) {
    tally.checkKeys(payload, knownPayloadKeys, eventType)
  }
}

function parseSessionMeta(
  record: JsonRecord,
  lineNumber: number,
  tally?: EventTally,
): LineOutcome<CodexEventBody> {
  const parsed = CodexSessionMetaSchema.safeParse(record)
  if (!parsed.success) {
    tally?.recordMalformed()
    return { kind: 'malformed', error: MalformedLogLine.invalidShape(lineNumber, 'session_meta') }
  }
  checkPayloadKeys(tally, record, CODEX_SESSION_META_KEYS, 'session_meta')
  tally?.recordEvent()

  const p = parsed.data.payload
  const subagent = typeof p.source === 'object' && p.source !== null ? p.source.subagent : undefined
  const spawn =
    typeof subagent === 'object' && subagent !== null ? subagent.thread_spawn : undefined
  const parentThreadId = nonEmpty(spawn?.parent_thread_id) ?? nonEmpty(p.parent_thread_id)
  const agentRole =
    nonEmpty(spawn?.agent_role) ??
    nonEmpty(p.agent_role) ??
    (typeof subagent === 'object' && subagent !== null ? nonEmpty(subagent.other) : null) ??
    (typeof subagent === 'string' ? nonEmpty(subagent) : null)

  return {
    kind: 'record',
    event: {
      kind: 'session_meta',
      timestamp: instantOfIso(parsed.data.timestamp),
      id: nonEmpty(p.id),
      sessionId: nonEmpty(p.session_id),
      metaTimestamp: instantOfIso(p.timestamp),
      cwd: absPathOrNull(p.cwd),
      cliVersion: nonEmpty(p.cli_version),
      originator: nonEmpty(p.originator),
      parentThreadId,
      forkedFromId: nonEmpty(p.forked_from_id),
      agentRole,
      agentDepth:
        typeof spawn?.depth === 'number' && Number.isInteger(spawn.depth) && spawn.depth >= 1
          ? spawn.depth
          : null,
      isSubAgent: subagent !== undefined && subagent !== null || parentThreadId !== null,
      modelProvider: nonEmpty(p.model_provider),
      agentPath: nonEmpty(p.agent_path) ?? nonEmpty(spawn?.agent_path),
      historyStartOrdinal:
        typeof p.subagent_history_start_ordinal === 'number' &&
        Number.isInteger(p.subagent_history_start_ordinal)
          ? p.subagent_history_start_ordinal
          : null,
    },
  }
}

function parseResponseItem(
  record: JsonRecord,
  lineNumber: number,
  subType: string,
  tally?: EventTally,
): LineOutcome<CodexEventBody> {
  const eventKey = `response_item/${subType}`

  if (subType === 'message') {
    const parsed = CodexResponseMessageSchema.safeParse(record)
    if (!parsed.success) {
      tally?.recordMalformed()
      return { kind: 'malformed', error: MalformedLogLine.invalidShape(lineNumber, eventKey) }
    }
    checkPayloadKeys(tally, record, RESPONSE_MESSAGE_KEYS, eventKey)
    tally?.recordEvent()
    return {
      kind: 'record',
      event: {
        kind: 'response_message',
        timestamp: instantOfIso(parsed.data.timestamp),
        id: nonEmpty(parsed.data.payload.id),
        role: parsed.data.payload.role,
        text: messageTextOf(parsed.data.payload.content),
      },
    }
  }

  if (CODEX_TOOL_CALL_TYPES.has(subType)) {
    const parsed = CodexResponseToolCallSchema.safeParse(record)
    if (!parsed.success) {
      tally?.recordMalformed()
      return { kind: 'malformed', error: MalformedLogLine.invalidShape(lineNumber, eventKey) }
    }
    checkPayloadKeys(tally, record, TOOL_CALL_KEYS, eventKey)
    tally?.recordEvent()
    const p = parsed.data.payload
    return {
      kind: 'record',
      event: {
        kind: 'tool_call',
        timestamp: instantOfIso(parsed.data.timestamp),
        payloadType: p.type,
        callId: nonEmpty(p.call_id) ?? nonEmpty(p.id),
        id: nonEmpty(p.id),
        name: nonEmpty(p.name) ?? nonEmpty(p.tool) ?? p.type,
        arguments: p.arguments ?? p.input ?? null,
        status: nonEmpty(p.status),
        server: nonEmpty(p.server),
      },
    }
  }

  if (CODEX_TOOL_OUTPUT_TYPES.has(subType)) {
    const parsed = CodexResponseToolOutputSchema.safeParse(record)
    if (!parsed.success) {
      tally?.recordMalformed()
      return { kind: 'malformed', error: MalformedLogLine.invalidShape(lineNumber, eventKey) }
    }
    checkPayloadKeys(tally, record, TOOL_OUTPUT_KEYS, eventKey)
    tally?.recordEvent()
    const p = parsed.data.payload
    const output = p.output ?? p.result ?? p.error ?? null
    const isError =
      p.is_error === true ||
      p.status === 'error' ||
      p.status === 'failed' ||
      (p.error !== undefined && p.error !== null)

    return {
      kind: 'record',
      event: {
        kind: 'tool_output',
        timestamp: instantOfIso(parsed.data.timestamp),
        payloadType: p.type,
        callId: nonEmpty(p.call_id) ?? nonEmpty(p.id),
        id: nonEmpty(p.id),
        output,
        isError,
      },
    }
  }

  tally?.checkKeys(record, CODEX_TOP_KEYS, eventKey)
  tally?.recordEvent()
  return { kind: 'record', event: { kind: 'other', timestamp: instantOfIso(record['timestamp']), type: eventKey } }
}

function parseEventMsg(
  record: JsonRecord,
  lineNumber: number,
  subType: string,
  tally?: EventTally,
): LineOutcome<CodexEventBody> {
  const eventKey = `event_msg/${subType}`

  if (subType === 'token_count') {
    const parsed = CodexEventTokenCountSchema.safeParse(record)
    if (!parsed.success) {
      tally?.recordMalformed()
      return { kind: 'malformed', error: MalformedLogLine.invalidShape(lineNumber, eventKey) }
    }
    checkPayloadKeys(tally, record, TOKEN_COUNT_KEYS, eventKey)
    tally?.recordEvent()
    const p = parsed.data.payload
    const rawPayload = record['payload']
    const rawLimits = isRecord(rawPayload) ? rawPayload['rate_limits'] : undefined
    return {
      kind: 'record',
      event: {
        kind: 'token_count',
        timestamp: instantOfIso(parsed.data.timestamp),
        totalTokenUsage: rawUsageOf(p.info?.total_token_usage),
        lastTokenUsage: rawUsageOf(p.info?.last_token_usage),
        modelContextWindow: finiteOrNull(p.info?.model_context_window),
        rateLimits: codexLimitsOf(rawLimits),
        limitId: nonEmpty(p.rate_limits?.limit_id),
      },
    }
  }

  if (subType === 'task_started') {
    const parsed = CodexEventTaskStartedSchema.safeParse(record)
    if (!parsed.success) {
      tally?.recordMalformed()
      return { kind: 'malformed', error: MalformedLogLine.invalidShape(lineNumber, eventKey) }
    }
    checkPayloadKeys(tally, record, TASK_STARTED_KEYS, eventKey)
    tally?.recordEvent()
    return {
      kind: 'record',
      event: {
        kind: 'task_started',
        timestamp: instantOfIso(parsed.data.timestamp),
        turnId: nonEmpty(parsed.data.payload.turn_id),
        startedAt: finiteOrNull(parsed.data.payload.started_at),
      },
    }
  }

  if (subType === 'task_complete') {
    const parsed = CodexEventTaskCompleteSchema.safeParse(record)
    if (!parsed.success) {
      tally?.recordMalformed()
      return { kind: 'malformed', error: MalformedLogLine.invalidShape(lineNumber, eventKey) }
    }
    checkPayloadKeys(tally, record, TASK_COMPLETE_KEYS, eventKey)
    tally?.recordEvent()
    const p = parsed.data.payload
    return {
      kind: 'record',
      event: {
        kind: 'task_complete',
        timestamp: instantOfIso(parsed.data.timestamp),
        turnId: nonEmpty(p.turn_id),
        lastAgentMessage: typeof p.last_agent_message === 'string' ? p.last_agent_message : null,
        startedAt: finiteOrNull(p.started_at),
        completedAt: finiteOrNull(p.completed_at),
        durationMs: finiteOrNull(p.duration_ms),
        limitExceeded: limitExceeded(p.error),
      },
    }
  }

  if (subType === 'item_completed') {
    const parsed = CodexEventItemCompletedSchema.safeParse(record)
    if (!parsed.success) {
      tally?.recordMalformed()
      return { kind: 'malformed', error: MalformedLogLine.invalidShape(lineNumber, eventKey) }
    }
    checkPayloadKeys(tally, record, ITEM_COMPLETED_KEYS, eventKey)
    tally?.recordEvent()
    const p = parsed.data.payload
    return {
      kind: 'record',
      event: {
        kind: 'item_completed',
        timestamp: instantOfIso(parsed.data.timestamp),
        turnId: nonEmpty(p.turn_id),
        startedAtMs: finiteOrNull(p.started_at_ms),
        completedAtMs: finiteOrNull(p.completed_at_ms),
        item: p.item ?? null,
      },
    }
  }

  tally?.checkKeys(record, CODEX_TOP_KEYS, eventKey)
  tally?.recordEvent()
  return { kind: 'record', event: { kind: 'other', timestamp: instantOfIso(record['timestamp']), type: eventKey } }
}

/**
 * Parses one line of a Codex rollout JSONL file into a typed `CodexLogEvent`.
 * Never throws; unknown types (`<type>` or `<type>/<payload.type>`) yield
 * `{ kind: 'unknown', type }` and broken lines yield `{ kind: 'malformed', error }`.
 */
export function parseCodexLine(
  line: string,
  lineNumber: number,
  tally?: EventTally,
  onRecord?: (record: JsonRecord) => void,
): LineOutcome<CodexLogEvent> {
  const env = parseJsonLineEnvelope(line, lineNumber)
  if (env.kind === 'blank') {
    tally?.recordBlank()
    return env
  }
  if (env.kind === 'malformed') {
    tally?.recordMalformed()
    return env
  }
  onRecord?.(env.record)
  const outcome = parseCodexRecord(env.type, env.record, lineNumber, tally)
  if (outcome.kind !== 'record') return outcome
  const raw = env.record['ordinal']
  const ordinal = typeof raw === 'number' && Number.isInteger(raw) ? raw : null
  return { kind: 'record', event: { ...outcome.event, ordinal } }
}

function parseCodexRecord(
  type: string,
  record: JsonRecord,
  lineNumber: number,
  tally?: EventTally,
): LineOutcome<CodexEventBody> {
  if (!CODEX_KNOWN_TYPES.has(type)) {
    tally?.recordUnknownType(type)
    return { kind: 'unknown', type }
  }

  const subTypes = CODEX_KNOWN_TYPES.get(type) ?? null
  if (subTypes !== null) {
    const payload = record['payload']
    const subType = isRecord(payload) ? payload['type'] : undefined
    if (typeof subType !== 'string' || subType.length === 0) {
      tally?.recordMalformed()
      return { kind: 'malformed', error: MalformedLogLine.noKind(lineNumber) }
    }
    if (!subTypes.has(subType)) {
      const unknownName = `${type}/${subType}`
      tally?.recordUnknownType(unknownName)
      return { kind: 'unknown', type: unknownName }
    }
    if (type === 'response_item') return parseResponseItem(record, lineNumber, subType, tally)
    return parseEventMsg(record, lineNumber, subType, tally)
  }

  if (type === 'session_meta') return parseSessionMeta(record, lineNumber, tally)

  if (type === 'turn_context') {
    const parsed = CodexTurnContextSchema.safeParse(record)
    if (!parsed.success) {
      tally?.recordMalformed()
      return { kind: 'malformed', error: MalformedLogLine.invalidShape(lineNumber, type) }
    }
    checkPayloadKeys(tally, record, CODEX_TURN_CONTEXT_KEYS, type)
    tally?.recordEvent()
    const p = parsed.data.payload
    return {
      kind: 'record',
      event: {
        kind: 'turn_context',
        timestamp: instantOfIso(parsed.data.timestamp),
        turnId: nonEmpty(p.turn_id),
        rootTurnId: nonEmpty(p.root_turn_id),
        cwd: absPathOrNull(p.cwd),
        model: nonEmpty(p.model),
        effort: nonEmpty(p.effort),
      },
    }
  }

  if (type === 'token_usage_record') {
    const parsed = CodexTokenUsageRecordSchema.safeParse(record)
    if (!parsed.success) {
      tally?.recordMalformed()
      return { kind: 'malformed', error: MalformedLogLine.invalidShape(lineNumber, type) }
    }
    checkPayloadKeys(tally, record, TOKEN_USAGE_KEYS, type)
    tally?.recordEvent()
    const p = parsed.data.payload
    return {
      kind: 'record',
      event: {
        kind: 'token_usage_record',
        timestamp: instantOfIso(parsed.data.timestamp),
        sessionId: nonEmpty(p.session_id),
        turnId: nonEmpty(p.turn_id),
        responseId: nonEmpty(p.response_id),
        usage: rawUsageOf(p.usage),
        turnTokenUsage: rawUsageOf(p.turn_token_usage),
        threadTokenUsage: rawUsageOf(p.thread_token_usage),
      },
    }
  }

  tally?.checkKeys(record, CODEX_TOP_KEYS, type)
  tally?.recordEvent()
  return { kind: 'record', event: { kind: 'other', timestamp: instantOfIso(record['timestamp']), type } }
}
