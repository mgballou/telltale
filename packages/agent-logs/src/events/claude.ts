/**
 * Typed line parser for Claude Code JSONL transcripts.
 *
 * Built on `transcript.ts` (`assistantRecordOf`, `usageOf`) and `head.ts`
 * (`instantOfIso`, `isRecord`), validated at the boundary by Zod 4 loose schemas
 * in `src/schema/claude.ts`.
 */

import { MalformedLogLine } from '../errors.js'
import type { JsonRecord } from '../head.js'
import { instantOfIso, isRecord } from '../head.js'
import type { AbsPath, Instant } from '../primitives.js'
import { absPath, isAbsolutePath } from '../primitives.js'
import type { TokenSums } from '../pricing.js'
import type { ClaudeContentBlockParsed } from '../schema/claude.js'
import {
  CLAUDE_KNOWN_TYPES,
  CLAUDE_TOP_KEYS,
  ClaudeAssistantRecordSchema,
  ClaudeSystemRecordSchema,
  ClaudeUserRecordSchema,
} from '../schema/claude.js'
import type { AssistantRecord } from '../transcript.js'
import { assistantRecordOf, usageOf } from '../transcript.js'
import type { EventTally, LineOutcome } from './common.js'
import { parseJsonLineEnvelope } from './common.js'

const SYNTHETIC_MODEL = '<synthetic>'

export type ClaudeAssistantBlock =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'thinking'; readonly thinking: string }
  | {
      readonly kind: 'tool_use'
      readonly id: string | null
      readonly name: string
      readonly input: Readonly<Record<string, unknown>>
      readonly serverToolUse: boolean
    }
  | { readonly kind: 'other'; readonly type: string }

export type ClaudeUserBlock =
  | { readonly kind: 'text'; readonly text: string }
  | {
      readonly kind: 'tool_result'
      readonly toolUseId: string | null
      readonly isError: boolean
      readonly contentText: string | null
    }
  | { readonly kind: 'other'; readonly type: string }

export interface ClaudeEventCommon {
  readonly timestamp: Instant | null
  readonly uuid: string | null
  readonly parentUuid: string | null
  readonly sessionId: string | null
  readonly cwd: AbsPath | null
  readonly version: string | null
  readonly entrypoint: string | null
  readonly isSidechain: boolean
}

export type ClaudeLogEvent =
  | (ClaudeEventCommon & {
      readonly kind: 'assistant'
      readonly requestId: string | null
      readonly messageId: string | null
      readonly model: string | null
      readonly isSynthetic: boolean
      readonly isApiErrorMessage: boolean
      /** The runner's own word for an API error, such as `rate_limit`; null when it gave none. */
      readonly apiErrorKind: string | null
      readonly stopReason: string | null
      readonly usage: TokenSums | null
      readonly assistantRecord: AssistantRecord | null
      readonly content: readonly ClaudeAssistantBlock[]
    })
  | (ClaudeEventCommon & {
      readonly kind: 'user'
      readonly isMeta: boolean
      readonly isCompactSummary: boolean
      readonly originKind: string | null
      readonly promptSource: string | null
      readonly text: string | null
      readonly blocks: readonly ClaudeUserBlock[]
      readonly isToolResultOnly: boolean
      readonly toolUseResultAgentId: string | null
    })
  | (ClaudeEventCommon & {
      readonly kind: 'system'
      readonly subtype: string | null
      readonly durationMs: number | null
    })
  | (ClaudeEventCommon & {
      readonly kind: 'other'
      readonly type: string
      readonly title: string | null
    })

const nonEmpty = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

const absPathOrNull = (value: unknown): AbsPath | null =>
  typeof value === 'string' && isAbsolutePath(value) ? absPath(value) : null

function commonFields(record: JsonRecord): ClaudeEventCommon {
  return {
    timestamp: instantOfIso(record['timestamp']),
    uuid: nonEmpty(record['uuid']),
    parentUuid: nonEmpty(record['parentUuid']),
    sessionId: nonEmpty(record['sessionId']),
    cwd: absPathOrNull(record['cwd']),
    version: nonEmpty(record['version']),
    entrypoint: nonEmpty(record['entrypoint']),
    isSidechain: record['isSidechain'] === true,
  }
}

function assistantBlocksOf(
  content: string | readonly ClaudeContentBlockParsed[] | null | undefined,
): readonly ClaudeAssistantBlock[] {
  if (content === null || content === undefined) return []
  if (typeof content === 'string') return [{ kind: 'text', text: content }]

  const blocks: ClaudeAssistantBlock[] = []
  for (const block of content) {
    if (block.type === 'text') {
      blocks.push({ kind: 'text', text: block.text ?? '' })
    } else if (block.type === 'thinking') {
      blocks.push({ kind: 'thinking', thinking: block.thinking ?? '' })
    } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
      blocks.push({
        kind: 'tool_use',
        id: nonEmpty(block.id),
        name: block.name ?? block.type,
        input: block.input ?? {},
        serverToolUse: block.type === 'server_tool_use',
      })
    } else {
      blocks.push({ kind: 'other', type: block.type })
    }
  }
  return blocks
}

function textFromToolResultContent(content: unknown): string | null {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item)
    } else if (isRecord(item) && typeof item['text'] === 'string') {
      parts.push(item['text'])
    }
  }
  return parts.length > 0 ? parts.join('\n') : null
}

function userContentOf(
  content: string | readonly (string | ClaudeContentBlockParsed)[] | null | undefined,
): {
  readonly text: string | null
  readonly blocks: readonly ClaudeUserBlock[]
  readonly isToolResultOnly: boolean
} {
  if (content === null || content === undefined) {
    return { text: null, blocks: [], isToolResultOnly: false }
  }
  if (typeof content === 'string') {
    return { text: content, blocks: [{ kind: 'text', text: content }], isToolResultOnly: false }
  }

  const blocks: ClaudeUserBlock[] = []
  const textParts: string[] = []
  let hasToolResult = false
  let hasNonToolResult = false

  for (const item of content) {
    if (typeof item === 'string') {
      hasNonToolResult = true
      textParts.push(item)
      blocks.push({ kind: 'text', text: item })
      continue
    }
    if (item.type === 'text') {
      const text = item.text ?? ''
      hasNonToolResult = true
      textParts.push(text)
      blocks.push({ kind: 'text', text })
    } else if (item.type === 'tool_result') {
      hasToolResult = true
      blocks.push({
        kind: 'tool_result',
        toolUseId: nonEmpty(item.tool_use_id),
        isError: item.is_error === true,
        contentText: textFromToolResultContent(item.content),
      })
    } else {
      hasNonToolResult = true
      blocks.push({ kind: 'other', type: item.type })
    }
  }

  return {
    text: textParts.length > 0 ? textParts.join('\n') : null,
    blocks,
    isToolResultOnly: hasToolResult && !hasNonToolResult,
  }
}

function titleOfThinRecord(record: JsonRecord): string | null {
  return (
    nonEmpty(record['customTitle']) ??
    nonEmpty(record['aiTitle']) ??
    nonEmpty(record['title']) ??
    nonEmpty(record['lastPrompt'])
  )
}

/**
 * Parses one line of a Claude Code JSONL transcript into a typed `ClaudeLogEvent`.
 * Never throws; unknown record types yield `{ kind: 'unknown', type }` and broken
 * lines yield `{ kind: 'malformed', error }`.
 */
export function parseClaudeLine(
  line: string,
  lineNumber: number,
  tally?: EventTally,
  onRecord?: (record: JsonRecord) => void,
): LineOutcome<ClaudeLogEvent> {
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
  onRecord?.(record)
  if (!CLAUDE_KNOWN_TYPES.has(type)) {
    tally?.recordUnknownType(type)
    return { kind: 'unknown', type }
  }

  if (type === 'assistant') {
    const parsed = ClaudeAssistantRecordSchema.safeParse(record)
    if (!parsed.success) {
      tally?.recordMalformed()
      return { kind: 'malformed', error: MalformedLogLine.invalidShape(lineNumber, type) }
    }
    tally?.checkKeys(record, CLAUDE_TOP_KEYS, type)
    tally?.recordEvent()

    const data = parsed.data
    const model = nonEmpty(data.message.model)
    const rawUsage = record['message']
    const usageRecord =
      isRecord(rawUsage) && isRecord(rawUsage['usage']) ? rawUsage['usage'] : null
    const usage = usageRecord === null ? null : usageOf(usageRecord)

    return {
      kind: 'record',
      event: {
        ...commonFields(record),
        kind: 'assistant',
        requestId: nonEmpty(data.requestId),
        messageId: nonEmpty(data.message.id),
        model,
        isSynthetic: model === SYNTHETIC_MODEL,
        isApiErrorMessage: data.isApiErrorMessage === true,
        apiErrorKind: typeof record['error'] === 'string' ? nonEmpty(record['error']) : null,
        stopReason: nonEmpty(data.message.stop_reason),
        usage,
        assistantRecord: assistantRecordOf(record),
        content: assistantBlocksOf(data.message.content),
      },
    }
  }

  if (type === 'user') {
    const parsed = ClaudeUserRecordSchema.safeParse(record)
    if (!parsed.success) {
      tally?.recordMalformed()
      return { kind: 'malformed', error: MalformedLogLine.invalidShape(lineNumber, type) }
    }
    tally?.checkKeys(record, CLAUDE_TOP_KEYS, type)
    tally?.recordEvent()

    const data = parsed.data
    const content = userContentOf(data.message?.content)
    const toolUseResultAgentId = isRecord(data.toolUseResult)
      ? nonEmpty(data.toolUseResult['agentId'])
      : null

    return {
      kind: 'record',
      event: {
        ...commonFields(record),
        kind: 'user',
        isMeta: data.isMeta === true,
        isCompactSummary: data.isCompactSummary === true,
        originKind: nonEmpty(data.origin?.kind),
        promptSource: nonEmpty(data.promptSource),
        text: content.text,
        blocks: content.blocks,
        isToolResultOnly: content.isToolResultOnly,
        toolUseResultAgentId,
      },
    }
  }

  if (type === 'system') {
    const parsed = ClaudeSystemRecordSchema.safeParse(record)
    if (!parsed.success) {
      tally?.recordMalformed()
      return { kind: 'malformed', error: MalformedLogLine.invalidShape(lineNumber, type) }
    }
    tally?.checkKeys(record, CLAUDE_TOP_KEYS, type)
    tally?.recordEvent()

    const data = parsed.data
    return {
      kind: 'record',
      event: {
        ...commonFields(record),
        kind: 'system',
        subtype: nonEmpty(data.subtype),
        durationMs: typeof data.durationMs === 'number' ? data.durationMs : null,
      },
    }
  }

  tally?.checkKeys(record, CLAUDE_TOP_KEYS, type)
  tally?.recordEvent()
  return {
    kind: 'record',
    event: {
      ...commonFields(record),
      kind: 'other',
      type,
      title: titleOfThinRecord(record),
    },
  }
}
