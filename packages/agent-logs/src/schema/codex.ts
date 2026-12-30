/**
 * Zod 4 schemas for Codex rollout JSONL records.
 *
 * Every object schema uses `z.looseObject` so forward-compatible fields pass
 * through and unknown keys can be counted per type.
 */

import { z } from 'zod'

/** Top-level keys known on Codex rollout lines. */
export const CODEX_TOP_KEYS: ReadonlySet<string> = new Set([
  'metadata',
  'ordinal',
  'payload',
  'timestamp',
  'type',
])

/** Known `event_msg` payload subtypes. */
export const CODEX_EVENT_MSG_TYPES: ReadonlySet<string> = new Set([
  'item_completed',
  'raw_response_completed',
  'task_complete',
  'task_started',
  'thread_settings_applied',
  'token_count',
  'turn_aborted',
])

/** Known `response_item` payload subtypes. */
export const CODEX_RESPONSE_ITEM_TYPES: ReadonlySet<string> = new Set([
  'additional_tools',
  'agent_message',
  'compaction',
  'configuration_update',
  'custom_tool_call',
  'custom_tool_call_output',
  'function_call',
  'function_call_output',
  'mcp_tool_call',
  'mcp_tool_call_output',
  'message',
  'reasoning',
  'web_search_call',
])

/** Known top-level Codex `type` values with optional subtype sets. */
export const CODEX_KNOWN_TYPES: ReadonlyMap<string, ReadonlySet<string> | null> = new Map([
  ['compacted', null],
  ['inter_agent_communication_metadata', null],
  ['session_meta', null],
  ['token_usage_record', null],
  ['turn_context', null],
  ['world_state', null],
  ['event_msg', CODEX_EVENT_MSG_TYPES],
  ['response_item', CODEX_RESPONSE_ITEM_TYPES],
])

export const CODEX_SESSION_META_KEYS: ReadonlySet<string> = new Set(
  (
    'account_scoped agent_nickname agent_path agent_role base_instructions cli_version ' +
    'context_window creator_account_id creator_user_id cwd forked_from_id git history_mode id ' +
    'model_provider multi_agent_version originator parent_thread_id runtime_workspace_roots ' +
    'session_id source subagent_history_start_ordinal thread_source timestamp'
  ).split(' '),
)

export const CODEX_TURN_CONTEXT_KEYS: ReadonlySet<string> = new Set(
  (
    'approval_policy approvals_reviewer collaboration_mode comp_hash cwd cyber_access_program ' +
    'disabled_plugin_ids effort file_system_sandbox_policy model multi_agent_version ' +
    'permission_profile realtime_active root_turn_id sandbox_policy summary turn_id'
  ).split(' '),
)

export const CODEX_TOOL_CALL_TYPES = new Set([
  'function_call',
  'custom_tool_call',
  'mcp_tool_call',
  'web_search_call',
])

export const CODEX_TOOL_OUTPUT_TYPES = new Set([
  'function_call_output',
  'custom_tool_call_output',
  'mcp_tool_call_output',
])

const CODEX_ENVELOPE_FIELDS = {
  timestamp: z.string().nullish(),
  type: z.string().min(1),
  ordinal: z.number().nullish(),
  metadata: z.unknown().optional(),
}

export const CodexTokenUsageBlockSchema = z.looseObject({
  input_tokens: z.number().nullish(),
  cached_input_tokens: z.number().nullish(),
  cache_write_input_tokens: z.number().nullish(),
  output_tokens: z.number().nullish(),
  reasoning_output_tokens: z.number().nullish(),
  total_tokens: z.number().nullish(),
})

export const CodexThreadSpawnSchema = z.looseObject({
  parent_thread_id: z.string().nullish(),
  depth: z.number().nullish(),
  agent_role: z.string().nullish(),
  agent_nickname: z.string().nullish(),
  agent_path: z.string().nullish(),
})

export const CodexSourceSubagentSchema = z.union([
  z.string(),
  z.looseObject({
    thread_spawn: CodexThreadSpawnSchema.nullish(),
    other: z.string().nullish(),
  }),
])

export const CodexSessionMetaPayloadSchema = z.looseObject({
  id: z.string().nullish(),
  session_id: z.string().nullish(),
  timestamp: z.string().nullish(),
  cwd: z.string().nullish(),
  cli_version: z.string().nullish(),
  originator: z.string().nullish(),
  source: z
    .union([
      z.string(),
      z.looseObject({
        subagent: CodexSourceSubagentSchema.nullish(),
      }),
    ])
    .nullish(),
  parent_thread_id: z.string().nullish(),
  forked_from_id: z.string().nullish(),
  agent_role: z.string().nullish(),
  agent_path: z.string().nullish(),
  subagent_history_start_ordinal: z.number().nullish(),
  model_provider: z.string().nullish(),
})

export const CodexSessionMetaSchema = z.looseObject({
  ...CODEX_ENVELOPE_FIELDS,
  type: z.literal('session_meta'),
  payload: CodexSessionMetaPayloadSchema,
})

export const CodexTurnContextPayloadSchema = z.looseObject({
  turn_id: z.string().nullish(),
  root_turn_id: z.string().nullish(),
  cwd: z.string().nullish(),
  model: z.string().nullish(),
  effort: z.string().nullish(),
})

export const CodexTurnContextSchema = z.looseObject({
  ...CODEX_ENVELOPE_FIELDS,
  type: z.literal('turn_context'),
  payload: CodexTurnContextPayloadSchema,
})

export const CodexTokenUsageRecordPayloadSchema = z.looseObject({
  session_id: z.string().nullish(),
  turn_id: z.string().nullish(),
  response_id: z.string().nullish(),
  usage: CodexTokenUsageBlockSchema.nullish(),
  turn_token_usage: CodexTokenUsageBlockSchema.nullish(),
  thread_token_usage: CodexTokenUsageBlockSchema.nullish(),
})

export const CodexTokenUsageRecordSchema = z.looseObject({
  ...CODEX_ENVELOPE_FIELDS,
  type: z.literal('token_usage_record'),
  payload: CodexTokenUsageRecordPayloadSchema,
})

export const CodexMessageBlockSchema = z.looseObject({
  type: z.string().nullish(),
  text: z.string().nullish(),
})

export const CodexResponseMessagePayloadSchema = z.looseObject({
  type: z.literal('message'),
  id: z.string().nullish(),
  role: z.string().min(1),
  content: z
    .union([z.string(), z.array(z.union([z.string(), CodexMessageBlockSchema]))])
    .nullish(),
})

export const CodexResponseToolCallPayloadSchema = z.looseObject({
  type: z.enum(['function_call', 'custom_tool_call', 'mcp_tool_call', 'web_search_call']),
  id: z.string().nullish(),
  call_id: z.string().nullish(),
  name: z.string().nullish(),
  tool: z.string().nullish(),
  arguments: z.union([z.string(), z.looseObject({})]).nullish(),
  input: z.union([z.string(), z.looseObject({})]).nullish(),
  status: z.string().nullish(),
  server: z.string().nullish(),
  action: z.unknown().optional(),
})

export const CodexResponseToolOutputPayloadSchema = z.looseObject({
  type: z.enum(['function_call_output', 'custom_tool_call_output', 'mcp_tool_call_output']),
  id: z.string().nullish(),
  call_id: z.string().nullish(),
  output: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
  is_error: z.boolean().nullish(),
  status: z.string().nullish(),
})

export const CodexEventTokenCountPayloadSchema = z.looseObject({
  type: z.literal('token_count'),
  info: z
    .looseObject({
      total_token_usage: CodexTokenUsageBlockSchema.nullish(),
      last_token_usage: CodexTokenUsageBlockSchema.nullish(),
      model_context_window: z.number().nullish(),
    })
    .nullish(),
  rate_limits: z
    .looseObject({
      limit_id: z.string().nullish(),
      limit_name: z.string().nullish(),
      primary: z.unknown().optional(),
      secondary: z.unknown().optional(),
    })
    .nullish(),
})

export const CodexEventTaskStartedPayloadSchema = z.looseObject({
  type: z.literal('task_started'),
  turn_id: z.string().nullish(),
  started_at: z.number().nullish(),
  model_context_window: z.number().nullish(),
})

export const CodexEventTaskCompletePayloadSchema = z.looseObject({
  type: z.literal('task_complete'),
  turn_id: z.string().nullish(),
  last_agent_message: z.string().nullish(),
  started_at: z.number().nullish(),
  completed_at: z.number().nullish(),
  duration_ms: z.number().nullish(),
  error: z.unknown().optional(),
})

export const CodexEventItemCompletedPayloadSchema = z.looseObject({
  type: z.literal('item_completed'),
  turn_id: z.string().nullish(),
  thread_id: z.string().nullish(),
  started_at_ms: z.number().nullish(),
  completed_at_ms: z.number().nullish(),
  content_token_count: z.number().nullish(),
  item: z.unknown().optional(),
})

export const CodexResponseMessageSchema = z.looseObject({
  ...CODEX_ENVELOPE_FIELDS,
  type: z.literal('response_item'),
  payload: CodexResponseMessagePayloadSchema,
})

export const CodexResponseToolCallSchema = z.looseObject({
  ...CODEX_ENVELOPE_FIELDS,
  type: z.literal('response_item'),
  payload: CodexResponseToolCallPayloadSchema,
})

export const CodexResponseToolOutputSchema = z.looseObject({
  ...CODEX_ENVELOPE_FIELDS,
  type: z.literal('response_item'),
  payload: CodexResponseToolOutputPayloadSchema,
})

export const CodexEventTokenCountSchema = z.looseObject({
  ...CODEX_ENVELOPE_FIELDS,
  type: z.literal('event_msg'),
  payload: CodexEventTokenCountPayloadSchema,
})

export const CodexEventTaskStartedSchema = z.looseObject({
  ...CODEX_ENVELOPE_FIELDS,
  type: z.literal('event_msg'),
  payload: CodexEventTaskStartedPayloadSchema,
})

export const CodexEventTaskCompleteSchema = z.looseObject({
  ...CODEX_ENVELOPE_FIELDS,
  type: z.literal('event_msg'),
  payload: CodexEventTaskCompletePayloadSchema,
})

export const CodexEventItemCompletedSchema = z.looseObject({
  ...CODEX_ENVELOPE_FIELDS,
  type: z.literal('event_msg'),
  payload: CodexEventItemCompletedPayloadSchema,
})

export type CodexTokenUsageBlockParsed = z.infer<typeof CodexTokenUsageBlockSchema>
export type CodexMessageBlockParsed = z.infer<typeof CodexMessageBlockSchema>
export type CodexSessionMetaParsed = z.infer<typeof CodexSessionMetaSchema>
export type CodexTurnContextParsed = z.infer<typeof CodexTurnContextSchema>
export type CodexTokenUsageRecordParsed = z.infer<typeof CodexTokenUsageRecordSchema>
export type CodexResponseMessageParsed = z.infer<typeof CodexResponseMessageSchema>
export type CodexResponseToolCallParsed = z.infer<typeof CodexResponseToolCallSchema>
export type CodexResponseToolOutputParsed = z.infer<typeof CodexResponseToolOutputSchema>
export type CodexEventTokenCountParsed = z.infer<typeof CodexEventTokenCountSchema>
export type CodexEventTaskStartedParsed = z.infer<typeof CodexEventTaskStartedSchema>
export type CodexEventTaskCompleteParsed = z.infer<typeof CodexEventTaskCompleteSchema>
export type CodexEventItemCompletedParsed = z.infer<typeof CodexEventItemCompletedSchema>
