/**
 * Typed line parser for Antigravity (`agy`) `transcript_full.jsonl` logs.
 *
 * One line is one step, keyed by `step_index`. The parser does not pair tool
 * calls with their results: `agy` writes no call id, and the results follow
 * the call positionally, which is the assembler's job. It does give
 * each call the id the assembler joins on, `"${step_index}:${j}"`.
 */

import { MalformedLogLine } from '../errors.js'
import { instantOfIso } from '../head.js'
import type { TokenSums } from '../pricing.js'
import type { Instant } from '../primitives.js'
import type { AgyLineParsed } from '../schema/agy.js'
import {
  AGY_KNOWN_TYPES,
  AGY_LINE_KEYS,
  AGY_MEDIA_KEYS,
  AGY_TOOL_CALL_KEYS,
  AgyLineSchema,
} from '../schema/agy.js'
import type { EventTally, LineOutcome } from './common.js'
import { parseJsonLineEnvelope } from './common.js'

/** Fields every `agy` line carries. `createdAt` has one-second resolution. */
export interface AgyEventCommon {
  readonly stepIndex: number
  /** `USER_EXPLICIT`, `MODEL` or `SYSTEM` on every line seen so far. */
  readonly source: string | null
  /** `DONE`, `RUNNING`, `ERROR` or `INVALID` on every line seen so far. */
  readonly status: string | null
  readonly createdAt: Instant | null
}

/** One entry of `PLANNER_RESPONSE.tool_calls`. */
export interface AgyToolCall {
  /** `"${stepIndex}:${index}"`: `agy` writes no call id of its own. */
  readonly callId: string
  /** Position in `tool_calls`; the call's result is the `index`-th result line after it. */
  readonly index: number
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
}

export interface AgyMedia {
  readonly mimeType: string | null
  readonly uri: string | null
}

export type AgyLogEvent =
  | (AgyEventCommon & {
      readonly kind: 'user_input'
      readonly text: string
    })
  | (AgyEventCommon & {
      readonly kind: 'planner_response'
      /** Absent on a third of the lines seen; the assembler carries the session's model. */
      readonly model: string | null
      /** `inputTokens` is already non-cached input; `agy` reports no cache writes. */
      readonly usage: TokenSums | null
      readonly thinking: string | null
      readonly text: string | null
      readonly toolCalls: readonly AgyToolCall[]
    })
  | (AgyEventCommon & {
      readonly kind: 'generic'
      readonly text: string
      readonly error: string | null
      /** `status === 'ERROR'` or an `error` field. */
      readonly isError: boolean
      /** A command's exit, on the records that carry one. */
      readonly exitCode: number | null
      readonly media: readonly AgyMedia[]
    })
  | (AgyEventCommon & {
      readonly kind: 'error_message'
      readonly text: string | null
      readonly error: string | null
    })
  | (AgyEventCommon & {
      readonly kind: 'system_message'
      readonly text: string
    })
  | (AgyEventCommon & {
      readonly kind: 'checkpoint'
      /** The compaction summary. A checkpoint names no model. */
      readonly text: string | null
      readonly usage: TokenSums | null
    })

const finiteOrZero = (value: number | null | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0

const nonEmpty = (value: string | null | undefined): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

/** `null` when the line carries none of the three token fields. */
function usageOf(line: AgyLineParsed): TokenSums | null {
  const { input_tokens: input, output_tokens: output, cache_read_tokens: cacheRead } = line
  if (input == null && output == null && cacheRead == null) return null
  return {
    inputTokens: finiteOrZero(input),
    outputTokens: finiteOrZero(output),
    cacheReadTokens: finiteOrZero(cacheRead),
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
  }
}

function toolCallsOf(line: AgyLineParsed, tally?: EventTally): readonly AgyToolCall[] {
  const calls = line.tool_calls ?? []
  return calls.map((call, index) => {
    tally?.checkKeys(call, AGY_TOOL_CALL_KEYS, `${line.type}.tool_calls`)
    return {
      callId: `${String(line.step_index)}:${String(index)}`,
      index,
      name: call.name,
      args: call.args ?? {},
    }
  })
}

function mediaOf(line: AgyLineParsed, tally?: EventTally): readonly AgyMedia[] {
  return (line.media ?? []).map((item) => {
    tally?.checkKeys(item, AGY_MEDIA_KEYS, `${line.type}.media`)
    return { mimeType: nonEmpty(item.mime_type), uri: nonEmpty(item.uri) }
  })
}

function eventOf(line: AgyLineParsed, tally?: EventTally): AgyLogEvent | null {
  const common: AgyEventCommon = {
    stepIndex: line.step_index,
    source: nonEmpty(line.source),
    status: nonEmpty(line.status),
    createdAt: instantOfIso(line.created_at),
  }

  switch (line.type) {
    case 'USER_INPUT':
      return { ...common, kind: 'user_input', text: line.content ?? '' }
    case 'PLANNER_RESPONSE':
      return {
        ...common,
        kind: 'planner_response',
        model: nonEmpty(line.model),
        usage: usageOf(line),
        thinking: line.thinking ?? null,
        text: line.content ?? null,
        toolCalls: toolCallsOf(line, tally),
      }
    case 'GENERIC': {
      const error = line.error ?? null
      return {
        ...common,
        kind: 'generic',
        text: line.content ?? '',
        error,
        isError: line.status === 'ERROR' || (error !== null && error.length > 0),
        exitCode: line.exit_code ?? null,
        media: mediaOf(line, tally),
      }
    }
    case 'ERROR_MESSAGE':
      return { ...common, kind: 'error_message', text: line.content ?? null, error: line.error ?? null }
    case 'SYSTEM_MESSAGE':
      return { ...common, kind: 'system_message', text: line.content ?? '' }
    case 'CHECKPOINT':
      return { ...common, kind: 'checkpoint', text: line.content ?? null, usage: usageOf(line) }
    default:
      return null
  }
}

/**
 * Parses one line of an `agy` `transcript_full.jsonl` into a typed `AgyLogEvent`.
 * Never throws. A type outside the six known ones yields `{ kind: 'unknown', type }`,
 * and a line that is not JSON, has no `type`, or has no whole `step_index`
 * yields `{ kind: 'malformed', error }`. With a `tally`, unknown keys are counted
 * per line type, and per `tool_calls` and `media` entry.
 */
export function parseAgyLine(
  line: string,
  lineNumber: number,
  tally?: EventTally,
): LineOutcome<AgyLogEvent> {
  const env = parseJsonLineEnvelope(line, lineNumber)
  if (env.kind === 'blank') {
    tally?.recordBlank()
    return env
  }
  if (env.kind === 'malformed') {
    tally?.recordMalformed()
    return env
  }

  const { type, record } = env
  if (!AGY_KNOWN_TYPES.has(type)) {
    tally?.recordUnknownType(type)
    return { kind: 'unknown', type }
  }

  const parsed = AgyLineSchema.safeParse(record)
  if (!parsed.success) {
    tally?.recordMalformed()
    return { kind: 'malformed', error: MalformedLogLine.invalidShape(lineNumber, type) }
  }

  tally?.checkKeys(record, AGY_LINE_KEYS, type)
  const event = eventOf(parsed.data, tally)
  if (event === null) {
    tally?.recordUnknownType(type)
    return { kind: 'unknown', type }
  }
  tally?.recordEvent()
  return { kind: 'record', event }
}
