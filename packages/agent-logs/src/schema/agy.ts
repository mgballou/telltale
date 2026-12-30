/**
 * Zod 4 schemas for Antigravity (`agy`) `transcript_full.jsonl` lines.
 *
 * Every object schema uses `z.looseObject` so new fields pass through and the
 * parser can count them per line type.
 */

import { z } from 'zod'

/** The six line types seen across this PC's `agy` transcripts. */
export const AGY_KNOWN_TYPES: ReadonlySet<string> = new Set([
  'USER_INPUT',
  'PLANNER_RESPONSE',
  'GENERIC',
  'SYSTEM_MESSAGE',
  'CHECKPOINT',
  'ERROR_MESSAGE',
])

/** Every key an `agy` line was seen to carry. */
export const AGY_LINE_KEYS: ReadonlySet<string> = new Set([
  'step_index',
  'source',
  'type',
  'status',
  'created_at',
  'content',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'tool_calls',
  'model',
  'thinking',
  'media',
  'error',
  'exit_code',
])

export const AgyToolCallSchema = z.looseObject({
  name: z.string().min(1),
  args: z.looseObject({}).nullish(),
})

export const AgyMediaSchema = z.looseObject({
  mime_type: z.string().nullish(),
  uri: z.string().nullish(),
})

export const AGY_TOOL_CALL_KEYS: ReadonlySet<string> = new Set(
  Object.keys(AgyToolCallSchema.shape),
)
export const AGY_MEDIA_KEYS: ReadonlySet<string> = new Set(Object.keys(AgyMediaSchema.shape))

/**
 * One `agy` line. `step_index` is required: a tool call's id is built from it.
 * Everything else is optional here, and each line type reads what it needs.
 */
export const AgyLineSchema = z.looseObject({
  step_index: z.number().int().nonnegative(),
  type: z.string().min(1),
  source: z.string().nullish(),
  status: z.string().nullish(),
  created_at: z.string().nullish(),
  content: z.string().nullish(),
  input_tokens: z.number().nullish(),
  output_tokens: z.number().nullish(),
  cache_read_tokens: z.number().nullish(),
  tool_calls: z.array(AgyToolCallSchema).nullish(),
  model: z.string().nullish(),
  thinking: z.string().nullish(),
  media: z.array(AgyMediaSchema).nullish(),
  error: z.string().nullish(),
  exit_code: z.number().nullish(),
})

export type AgyLineParsed = z.infer<typeof AgyLineSchema>
export type AgyToolCallParsed = z.infer<typeof AgyToolCallSchema>
