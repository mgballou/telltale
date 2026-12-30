/**
 * Zod 4 schemas for Claude Code JSONL records.
 *
 * Every object schema uses `z.looseObject` so forward-compatible fields added in
 * newer CLI versions pass through intact and can be tallied by key.
 */

import { z } from 'zod'

/** Top-level record `type` values read with a full schema by the step model. */
export const CLAUDE_SCHEMA_TYPES = new Set(['assistant', 'user', 'system'])

/** Every known Claude Code record `type` (head survey + step model). */
export const CLAUDE_KNOWN_TYPES: ReadonlySet<string> = new Set([
  'agent-name',
  'agent-setting',
  'ai-title',
  'api-request',
  'api-request-blob',
  'api-request-route',
  'api-request-shape',
  'artifact-autoreact-ledger',
  'artifact-comment-monitor',
  'assistant',
  'atis-latch',
  'attachment',
  'bridge-session',
  'call-started',
  'cost-state',
  'custom-title',
  'data-flow-incomplete',
  'data-flow-records',
  'derived-from',
  'file-history-delta',
  'file-history-snapshot',
  'fork-context-ref',
  'frame-link',
  'last-prompt',
  'mode',
  'permission-mode',
  'pr-link',
  'queue-operation',
  'session-owner',
  'system',
  'tools-used',
  'user',
])

/** Every known top-level key in Claude Code JSONL transcripts. */
export const CLAUDE_TOP_KEYS: ReadonlySet<string> = new Set(
  (
    'accountUuid advisorModel agentId agentName agentSetting aiTitle apiBlockIndex apiError ' +
    'apiErrorParams apiErrorStatus artifactCount artifacts atis attachment attributionAgent ' +
    'attributionMcpServer attributionMcpTool attributionPlugin attributionSkill backup base ' +
    'bridgeSessionId cacheControl classifierBoundary classifierMetaLines clientPlatform codes ' +
    'commandRun commandUuid compactMetadata content contextLength cron cronKind customTitle cwd ' +
    'dataFlowOn deliveryId durationMs echoWireToolInputs effort entrypoint error ' +
    'failedHookErrorIndexes failedResponseHadNoToolCall foldedUuids frameUrl gitBranch hasOutput ' +
    'hasUnknownModelCost hash hookAdditionalContext hookCount hookErrors hookInfos id ' +
    'imagePasteIds interruptedMessageId isApiErrorMessage isCompactSummary isMeta isSidechain ' +
    'isSnapshotUpdate isVisibleInTranscriptOnly joinedNoticeLengths joinedNoticeOwn ' +
    'joinedNoticeRunIds keep lastPrompt lastSequenceNum leafUuid level logicalParentUuid madeBy ' +
    'mcpCallNotReadOnly mcpMeta message messageCount messageId mode modelUsage noOpStreak ' +
    'operation organizationUuid origin ownerAccountUuid ownerOrganizationUuid params ' +
    'parentLastUuid parentSessionId parentUuid path pendingBackgroundAgentCount perTurnEffort ' +
    'permissionDecision permissionMode prNumber prRepository prUrl preventedContinuation prompt ' +
    'promptCacheRequested promptId promptSource querySource queueOrigin queuePriority ' +
    'queueSkipAttachments queueSkipSlashCommands queueTranscriptOnly quotaLimits reason records ' +
    'remoteSourced rendered renderedBesideToolResult renderedInHumanTurn renderedRole ' +
    'requestDigest requestId requestRef requestedModel rowSource sandboxed scheduledFireId ' +
    'scheduledTaskId sentAtMs serverClassifierContext serverClassifierRequest sessionId ' +
    'session_id sessions shape shapeHash slug snapshot snapshotMessageId sourceToolAssistantUUID ' +
    'sourceToolUseID startTime stopReason streakStartedAt subtype summarizedTurnPromptUuids tail ' +
    'taskId taskKind thinkingDisplay thinkingDurationMs thread timestamp title ' +
    'toolDenialBeforeRun toolDenialKind toolEndsTurn toolInputStreamMs toolUseID toolUseResult ' +
    'tools totalAPIDuration totalAPIDurationWithoutRetries totalCostUSD totalDuration ' +
    'totalLinesAdded totalLinesRemoved totalToolDuration trackingPath turnAttributionKey ' +
    'turnCompanion turnOrigin turnPosition turnPromptId type url usageReport userType uuid v ' +
    'version wakeupSource wireIngestContext wireToolInputs'
  ).split(' '),
)

const CLAUDE_COMMON_FIELDS = {
  type: z.string().min(1),
  timestamp: z.string().nullish(),
  uuid: z.string().nullish(),
  parentUuid: z.string().nullish(),
  sessionId: z.string().nullish(),
  cwd: z.string().nullish(),
  version: z.string().nullish(),
  entrypoint: z.string().nullish(),
  isSidechain: z.boolean().nullish(),
  userType: z.string().nullish(),
  gitBranch: z.string().nullish(),
  slug: z.string().nullish(),
}

export const ClaudeCacheCreationSchema = z.looseObject({
  ephemeral_5m_input_tokens: z.number().nullish(),
  ephemeral_1h_input_tokens: z.number().nullish(),
})

export const ClaudeUsageSchema = z.looseObject({
  input_tokens: z.number().nullish(),
  output_tokens: z.number().nullish(),
  cache_read_input_tokens: z.number().nullish(),
  cache_creation_input_tokens: z.number().nullish(),
  cache_creation: ClaudeCacheCreationSchema.nullish(),
})

export const ClaudeContentBlockSchema = z.looseObject({
  type: z.string().min(1),
  text: z.string().nullish(),
  thinking: z.string().nullish(),
  id: z.string().nullish(),
  name: z.string().nullish(),
  input: z.looseObject({}).nullish(),
  tool_use_id: z.string().nullish(),
  is_error: z.boolean().nullish(),
  content: z.unknown().optional(),
})

export const ClaudeAssistantMessageSchema = z.looseObject({
  id: z.string().nullish(),
  type: z.string().nullish(),
  role: z.string().nullish(),
  model: z.string().nullish(),
  stop_reason: z.string().nullish(),
  content: z.union([z.string(), z.array(ClaudeContentBlockSchema)]).nullish(),
  usage: ClaudeUsageSchema.nullish(),
})

export const ClaudeAssistantRecordSchema = z.looseObject({
  ...CLAUDE_COMMON_FIELDS,
  type: z.literal('assistant'),
  requestId: z.string().nullish(),
  isApiErrorMessage: z.boolean().nullish(),
  message: ClaudeAssistantMessageSchema,
})

export const ClaudeUserMessageSchema = z.looseObject({
  role: z.string().nullish(),
  content: z
    .union([z.string(), z.array(z.union([z.string(), ClaudeContentBlockSchema]))])
    .nullish(),
})

export const ClaudeUserRecordSchema = z.looseObject({
  ...CLAUDE_COMMON_FIELDS,
  type: z.literal('user'),
  isMeta: z.boolean().nullish(),
  isCompactSummary: z.boolean().nullish(),
  origin: z.looseObject({ kind: z.string().nullish() }).nullish(),
  promptSource: z.string().nullish(),
  toolUseResult: z.unknown().optional(),
  sourceToolAssistantUUID: z.string().nullish(),
  message: ClaudeUserMessageSchema.nullish(),
})

export const ClaudeSystemRecordSchema = z.looseObject({
  ...CLAUDE_COMMON_FIELDS,
  type: z.literal('system'),
  subtype: z.string().nullish(),
  durationMs: z.number().nullish(),
  level: z.string().nullish(),
  content: z.unknown().optional(),
})

export type ClaudeAssistantRecordParsed = z.infer<typeof ClaudeAssistantRecordSchema>
export type ClaudeUserRecordParsed = z.infer<typeof ClaudeUserRecordSchema>
export type ClaudeSystemRecordParsed = z.infer<typeof ClaudeSystemRecordSchema>
export type ClaudeContentBlockParsed = z.infer<typeof ClaudeContentBlockSchema>
