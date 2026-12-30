/**
 * The head of a Claude Code transcript.
 *
 * Claude Code writes one JSONL file per session and one per sub-agent, under
 * the projects root:
 *
 * ```
 * <slug>/<session>.jsonl
 * <slug>/<session>/subagents/agent-<id>.jsonl
 * <slug>/<session>/subagents/agent-<id>.meta.json
 * ```
 *
 * The slug is the session's `cwd` with every character that is not a letter or
 * digit turned into a dash. It cannot be turned back, so this never reads it:
 * `cwd` comes from the records or is `absent`.
 *
 * What the first lines hold, checked on 27 Nov 2026 against 414 session files
 * and 733 sub-agent files (shapes only; `fixtures/head/` is invented):
 *
 * - A session file opens with bookkeeping records (`last-prompt`, `mode`,
 *   `permission-mode`, `session-owner`, `queue-operation`) that carry
 *   `sessionId` and no `cwd`. The first `cwd` and `version` arrive on the
 *   fourth to eighth line, and the first model on an `assistant` record later.
 * - A sub-agent file carries `cwd`, `version`, `timestamp` and `agentId` on its
 *   first line. Its `sessionId` is the **parent session's**, not its own: the
 *   sub-agent's id is its file name, `agent-<id>`.
 * - `agent-<id>.meta.json` names the `agentType` and `spawnDepth`. A sub-agent
 *   of a sub-agent (depth 2) names its spawner in `parentAgentId`; at depth 1
 *   there is no such key and the spawner is the folder's session.
 * - In 131 of 1,122 files the first timestamp was not the earliest in the
 *   head, by up to two minutes, so `startedAt` is the earliest seen.
 *
 * Written new; see `./head.ts` for what it follows.
 */

import type { FileAccess } from './file-access.js'
import type { Fact, HeadFile, HeadReader, HeadStop, JsonRecord, Lineage, SessionHead } from './head.js'
import {
  ABSENT,
  HEAD_BYTES,
  Tally,
  earlierOf,
  instantOfIso,
  isIdentifier,
  isRecord,
  readFact,
  readHeadFile,
  readHeadLines,
} from './head.js'
import type { AbsPath, Instant, SessionId } from './primitives.js'
import { absPath, isAbsolutePath, joinPath, sessionId } from './primitives.js'

/* ----------------------------------------------------------------- paths -- */

/** Where a transcript sits under the projects root, which says what it is. */
export type ClaudeLogPath =
  | { readonly kind: 'session'; readonly session: SessionId }
  | {
      readonly kind: 'sub-agent'
      /** The session whose folder holds this file: the run's top-level session. */
      readonly session: SessionId
      /** This sub-agent's own session id: the file name, `agent-<id>`. */
      readonly agent: SessionId
      /** `<id>` alone, as `agentId` and `parentAgentId` name it. */
      readonly agentId: string
    }

const SUB_AGENT_FILE = /^agent-(.+)\.jsonl$/

/**
 * `<slug>/<session>.jsonl` or `<slug>/<session>/subagents/agent-<id>.jsonl`,
 * relative to the projects root, read as a `ClaudeLogPath`. `null` for any other
 * shape. Either separator is accepted. The slug is checked for nothing and
 * returned to no one.
 */
export function claudeLogPathOf(relative: string): ClaudeLogPath | null {
  const parts = relative.replace(/\\/g, '/').replace(/^\.\//, '').split('/')

  if (parts.length === 2) {
    const [slug, file] = parts
    if (slug === undefined || slug.length === 0 || file === undefined) return null
    if (!file.endsWith('.jsonl')) return null
    const stem = file.slice(0, -'.jsonl'.length)
    return isIdentifier(stem) ? { kind: 'session', session: sessionId(stem) } : null
  }

  if (parts.length === 4) {
    const [slug, session, folder, file] = parts
    if (slug === undefined || slug.length === 0 || folder !== 'subagents') return null
    if (session === undefined || !isIdentifier(session) || file === undefined) return null
    const agentId = SUB_AGENT_FILE.exec(file)?.[1]
    if (agentId === undefined || !isIdentifier(agentId)) return null
    return {
      kind: 'sub-agent',
      session: sessionId(session),
      agent: sessionId(`agent-${agentId}`),
      agentId,
    }
  }

  return null
}

/* ------------------------------------------------------------------ meta -- */

/** `agent-<id>.meta.json`, beside the transcript `agent-<id>.jsonl`. */
export const claudeMetaPathOf = (transcript: AbsPath): AbsPath => absPath(`${transcript.slice(0, -'.jsonl'.length)}.meta.json`)

/** What `agent-<id>.meta.json` says about where a sub-agent sits. */
export interface ClaudeAgentMeta {
  readonly agentType: Fact<string>
  /** Present only past depth 1: the `<id>` of the sub-agent that spawned this one. */
  readonly parentAgentId: Fact<string>
  readonly spawnDepth: Fact<number>
  readonly unknownKeys: readonly string[]
}

/** Every key seen in the 733 meta files on one machine on 27 Nov 2026. */
const META_KEYS: ReadonlySet<string> = new Set([
  'agentType',
  'description',
  'finished',
  'isBuiltIn',
  'isFork',
  'launchedWithDefaults',
  'model',
  'modelNotNamed',
  'parentAgentId',
  'pickedEffortModel',
  'requestNonInteractive',
  'requestShape',
  'spawnDepth',
  'spawnedWithWorktree',
  'toolUseId',
  'worktreeBranch',
  'worktreeCleanlyRemoved',
  'worktreePath',
])

/** A meta file's text, read. `null` when it is not a JSON object. Never throws. */
export function claudeAgentMetaOf(text: string): ClaudeAgentMeta | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null

  const type = parsed['agentType']
  const parent = parsed['parentAgentId']
  const depth = parsed['spawnDepth']
  return {
    agentType: typeof type === 'string' && type.length > 0 ? readFact(type) : ABSENT,
    parentAgentId:
      typeof parent === 'string' && isIdentifier(parent) ? readFact(parent) : ABSENT,
    spawnDepth:
      typeof depth === 'number' && Number.isInteger(depth) && depth >= 1
        ? readFact(depth)
        : ABSENT,
    unknownKeys: Object.keys(parsed).filter((key) => !META_KEYS.has(key)),
  }
}

/* ----------------------------------------------------------------- lines -- */

/** Every record `type` seen in Claude Code transcripts on 27 Nov 2026. */
const TYPES: ReadonlySet<string> = new Set([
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

/** Every top-level record key seen in Claude Code transcripts on 27 Nov 2026. */
const KEYS: ReadonlySet<string> = new Set(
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

/** What Claude Code writes as the model of a turn no API call answered. */
const SYNTHETIC_MODEL = '<synthetic>'

/**
 * A Claude Code head, a line at a time. `meta` is the sub-agent's
 * `agent-<id>.meta.json`, read, or `null` when there is none; a session file
 * has none.
 */
export class ClaudeHeadReader implements HeadReader {
  readonly #path: ClaudeLogPath
  readonly #tally = new Tally()
  readonly #lineage: Lineage
  #startedAt: Instant | null = null
  #cwd: Fact<AbsPath> = ABSENT
  #model: Fact<string> = ABSENT
  #version: Fact<string> = ABSENT

  constructor(path: ClaudeLogPath, meta: ClaudeAgentMeta | null = null) {
    this.#path = path
    this.#lineage = lineageOf(path, meta, this.#tally)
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
      runner: 'claude_code',
      sessionId: this.#path.kind === 'session' ? this.#path.session : this.#path.agent,
      startedAt: this.#startedAt === null ? ABSENT : readFact(this.#startedAt),
      cwd: this.#cwd,
      model: this.#model,
      cliVersion: this.#version,
      lineage: this.#lineage,
      stop,
      tally: this.#tally.snapshot(),
    }
  }

  #take(record: JsonRecord): void {
    const tally = this.#tally
    const type = record['type']
    if (typeof type !== 'string') tally.skip('a record with no type')
    else if (!TYPES.has(type)) tally.unknownType(type)
    tally.keys(record, KEYS)

    if ('timestamp' in record) {
      const at = instantOfIso(record['timestamp'])
      if (at === null) tally.skip('timestamp: not ISO 8601')
      this.#startedAt = earlierOf(this.#startedAt, at)
    }

    if ('sessionId' in record && record['sessionId'] !== this.#path.session) {
      tally.skip('sessionId: not the one the path names')
    }

    if (this.#cwd.kind === 'absent' && 'cwd' in record) {
      const cwd = record['cwd']
      if (typeof cwd === 'string' && isAbsolutePath(cwd)) this.#cwd = readFact(absPath(cwd))
      else tally.skip('cwd: not an absolute path')
    }

    if (this.#version.kind === 'absent' && 'version' in record) {
      const version = record['version']
      if (typeof version === 'string' && version.length > 0) this.#version = readFact(version)
      else tally.skip('version: not a string')
    }

    const message = record['message']
    if (type === 'assistant' && this.#model.kind === 'absent' && isRecord(message)) {
      const model = message['model']
      if (model === SYNTHETIC_MODEL) tally.skip('model: <synthetic>')
      else if (typeof model === 'string' && model.length > 0) this.#model = readFact(model)
    }
  }

  #complete(): boolean {
    return (
      this.#startedAt !== null &&
      this.#cwd.kind === 'read' &&
      this.#model.kind === 'read' &&
      this.#version.kind === 'read'
    )
  }

  #done(): boolean {
    return this.#complete() || this.#tally.full
  }
}

/**
 * A sub-agent's spawner is the folder's session at depth 1 and
 * `agent-<parentAgentId>` past it. With no meta file the depth is unknown, so
 * the spawner is `absent`; the run's top-level session is still the folder's.
 */
function lineageOf(path: ClaudeLogPath, meta: ClaudeAgentMeta | null, tally: Tally): Lineage {
  if (path.kind === 'session') {
    if (meta !== null) tally.skip('agent meta: given for a session file')
    return { kind: 'root' }
  }

  if (meta === null) {
    tally.skip('agent meta: none beside the file')
    return {
      kind: 'sub-agent',
      parent: ABSENT,
      root: readFact(path.session),
      agentType: ABSENT,
      depth: ABSENT,
    }
  }

  for (const key of meta.unknownKeys) tally.unknownKey(`meta.${key}`)
  const parent =
    meta.parentAgentId.kind === 'read'
      ? readFact(sessionId(`agent-${meta.parentAgentId.value}`))
      : readFact(path.session)
  return {
    kind: 'sub-agent',
    parent,
    root: readFact(path.session),
    agentType: meta.agentType,
    depth: meta.spawnDepth,
  }
}

/**
 * The head of a Claude Code transcript from its first lines. Reads at most
 * `HEAD_LINES` of them and stops early once it has every fact.
 */
export function readClaudeHead(
  lines: Iterable<string>,
  path: ClaudeLogPath,
  meta: ClaudeAgentMeta | null = null,
): SessionHead {
  return readHeadLines(lines, new ClaudeHeadReader(path, meta))
}

/**
 * The head of one Claude Code transcript read through `files`. `relative` is
 * its path under `projectsRoot`: `<slug>/<session>.jsonl` or
 * `<slug>/<session>/subagents/agent-<id>.jsonl`. A sub-agent's
 * `agent-<id>.meta.json` beside it is read too; one that is missing or not JSON
 * leaves the sub-agent's type, depth and spawner `absent`.
 */
export async function readClaudeHeadFile(
  files: FileAccess,
  projectsRoot: AbsPath,
  relative: string,
  budget: number = HEAD_BYTES,
): Promise<HeadFile> {
  const at = claudeLogPathOf(relative)
  if (at === null) {
    return { kind: 'unread', why: `${relative} is not where Claude Code writes a transcript` }
  }

  const path = joinPath(projectsRoot, relative)
  const meta = at.kind === 'sub-agent' ? await agentMetaBeside(files, path) : null
  return readHeadFile(files, path, new ClaudeHeadReader(at, meta), budget)
}

async function agentMetaBeside(
  files: FileAccess,
  transcript: AbsPath,
): Promise<ClaudeAgentMeta | null> {
  const metaPath = claudeMetaPathOf(transcript)
  try {
    const info = await files.stat(metaPath)
    if (info === null || info.isDirectory) return null
    const bytes = await files.readRange(metaPath, 0, info.sizeBytes)
    return claudeAgentMetaOf(new TextDecoder('utf-8').decode(bytes))
  } catch {
    return null
  }
}
