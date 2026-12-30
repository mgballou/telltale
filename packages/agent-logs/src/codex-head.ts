/**
 * The head of a Codex rollout.
 *
 * Codex writes one JSONL file per session, sub-agents included:
 *
 * ```
 * <sessions root>/YYYY/MM/DD/rollout-<local start time>-<session uuid>.jsonl
 * ```
 *
 * Each line is `{ timestamp, type, payload }`. The first is `session_meta`,
 * which holds the id, start time, `cwd` and CLI version. The model is not in
 * it: it comes with the first `turn_context`, three to ten lines on.
 *
 * What the first lines hold, checked on 27 Nov 2026 against 781 rollouts
 * (shapes only; `fixtures/head/` is invented):
 *
 * - `session_meta.id` matched the file name's uuid in every file, and
 *   `session_meta.timestamp` was never later than its line's own timestamp.
 *   The time in the file name is local time, so this never reads it.
 * - **A sub-agent is marked two ways, not one.** 217 carry
 *   `source.subagent.thread_spawn.parent_thread_id`, with `depth` and
 *   `agent_role`. 270 more are `source.subagent.other: "guardian"` and one is
 *   `source.subagent: "review"`; these have no `thread_spawn`, and their parent
 *   is only in the top-level `parent_thread_id`. All 448 carry that top-level
 *   key, and where both exist they agree.
 * - A sub-agent's `session_id` is the run's top-level session, not its own id:
 *   all 448 named a rollout with no parent.
 * - **A forked sub-agent repeats its parent's `session_meta` on the next
 *   line**, with the parent's id and earlier start (196 files). Only the first
 *   `session_meta` is this file's; later ones are counted and passed over.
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
  isRecord,
  orFact,
  readFact,
  readHeadFile,
  readHeadLines,
  sessionIdOrNull,
} from './head.js'
import type { AbsPath, Instant, SessionId } from './primitives.js'
import { absPath, isAbsolutePath, sessionId } from './primitives.js'

/* ----------------------------------------------------------------- paths -- */

export interface CodexLogPath { readonly session: SessionId }

const ROLLOUT =
  /^rollout-.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i

/** `rollout-<time>-<uuid>.jsonl` (a bare file name or a path) → its session. `null` otherwise. */
export function codexLogPathOf(path: string): CodexLogPath | null {
  const name = path.replace(/\\/g, '/').split('/').pop() ?? ''
  const uuid = ROLLOUT.exec(name)?.[1]
  return uuid === undefined ? null : { session: sessionId(uuid) }
}

/* ----------------------------------------------------------------- lines -- */

/** Every line key seen in Codex rollouts on 27 Nov 2026. */
const KEYS: ReadonlySet<string> = new Set([
  'metadata',
  'ordinal',
  'payload',
  'timestamp',
  'type',
])

/** Every `type` seen, with the `payload.type`s seen under the two that have them. */
const TYPES: ReadonlyMap<string, ReadonlySet<string> | null> = new Map([
  ['compacted', null],
  ['inter_agent_communication_metadata', null],
  ['session_meta', null],
  ['token_usage_record', null],
  ['turn_context', null],
  ['world_state', null],
  [
    'event_msg',
    new Set([
      'item_completed',
      'raw_response_completed',
      'task_complete',
      'task_started',
      'thread_settings_applied',
      'token_count',
      'turn_aborted',
    ]),
  ],
  [
    'response_item',
    new Set([
      'additional_tools',
      'agent_message',
      'compaction',
      'configuration_update',
      'custom_tool_call',
      'custom_tool_call_output',
      'function_call',
      'function_call_output',
      'message',
      'reasoning',
    ]),
  ],
])

const SESSION_META_KEYS: ReadonlySet<string> = new Set(
  (
    'account_scoped agent_nickname agent_path agent_role base_instructions cli_version ' +
    'context_window ' +
    'creator_account_id creator_user_id cwd forked_from_id git history_mode id model_provider ' +
    'multi_agent_version originator parent_thread_id runtime_workspace_roots session_id source ' +
    'subagent_history_start_ordinal thread_source timestamp'
  ).split(' '),
)

const TURN_CONTEXT_KEYS: ReadonlySet<string> = new Set(
  (
    'approval_policy approvals_reviewer collaboration_mode comp_hash cwd cyber_access_program ' +
    'disabled_plugin_ids effort file_system_sandbox_policy model multi_agent_version ' +
    'permission_profile realtime_active root_turn_id sandbox_policy summary turn_id'
  ).split(' '),
)

/** A Codex head, a line at a time. */
export class CodexHeadReader implements HeadReader {
  readonly #path: CodexLogPath
  readonly #tally = new Tally()
  #session: SessionId | null = null
  #lineage: Lineage = ABSENT
  #startedAt: Instant | null = null
  #metaCwd: Fact<AbsPath> = ABSENT
  #turnCwd: Fact<AbsPath> = ABSENT
  #model: Fact<string> = ABSENT
  #version: Fact<string> = ABSENT
  #metaSeen = false

  constructor(path: CodexLogPath) {
    this.#path = path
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
      runner: 'codex',
      sessionId: this.#session ?? this.#path.session,
      startedAt: this.#startedAt === null ? ABSENT : readFact(this.#startedAt),
      cwd: orFact(this.#metaCwd, this.#turnCwd),
      model: this.#model,
      cliVersion: this.#version,
      lineage: this.#lineage,
      stop,
      tally: this.#tally.snapshot(),
    }
  }

  #take(record: JsonRecord): void {
    const tally = this.#tally
    tally.keys(record, KEYS)

    const type = record['type']
    const payload = isRecord(record['payload']) ? record['payload'] : null
    if (typeof type !== 'string') {
      tally.skip('a line with no type')
      return
    }
    if (!TYPES.has(type)) tally.unknownType(type)
    const payloadTypes = TYPES.get(type)
    const payloadType = payload?.['type']
    if (
      payloadTypes != null &&
      typeof payloadType === 'string' &&
      !payloadTypes.has(payloadType)
    ) {
      tally.unknownType(`${type}/${payloadType}`)
    }

    if (type === 'session_meta' && this.#metaSeen) {
      tally.skip('session_meta: not the first, so not this file’s')
      return
    }

    if ('timestamp' in record) {
      const at = instantOfIso(record['timestamp'])
      if (at === null) tally.skip('timestamp: not ISO 8601')
      this.#startedAt = earlierOf(this.#startedAt, at)
    }

    if (type === 'session_meta') {
      this.#metaSeen = true
      if (payload === null) tally.skip('session_meta: no payload')
      else this.#meta(payload)
    } else if (type === 'turn_context' && payload !== null) {
      this.#turnContext(payload)
    }
  }

  #meta(payload: JsonRecord): void {
    const tally = this.#tally
    tally.keys(payload, SESSION_META_KEYS, 'session_meta.')

    const id = sessionIdOrNull(payload['id'])
    if (id === null) tally.skip('session_meta.id: not an id')
    else if (id !== this.#path.session)
      tally.skip('session_meta.id: not the one the path names')
    this.#session = id

    if ('timestamp' in payload) {
      const at = instantOfIso(payload['timestamp'])
      if (at === null) tally.skip('session_meta.timestamp: not ISO 8601')
      this.#startedAt = earlierOf(this.#startedAt, at)
    }

    this.#metaCwd = this.#cwdOf(payload, 'session_meta.cwd')

    const version = payload['cli_version']
    if (typeof version === 'string' && version.length > 0) this.#version = readFact(version)
    else if (version !== undefined) tally.skip('session_meta.cli_version: not a string')

    this.#lineage = this.#lineageOf(payload, id ?? this.#path.session)
  }

  #turnContext(payload: JsonRecord): void {
    this.#tally.keys(payload, TURN_CONTEXT_KEYS, 'turn_context.')
    if (this.#turnCwd.kind === 'absent')
      this.#turnCwd = this.#cwdOf(payload, 'turn_context.cwd')

    const model = payload['model']
    if (this.#model.kind === 'absent' && typeof model === 'string' && model.length > 0) {
      this.#model = readFact(model)
    }
  }

  #cwdOf(payload: JsonRecord, what: string): Fact<AbsPath> {
    const cwd = payload['cwd']
    if (typeof cwd === 'string' && isAbsolutePath(cwd)) return readFact(absPath(cwd))
    if (cwd !== undefined) this.#tally.skip(`${what}: not an absolute path`)
    return ABSENT
  }

  /**
   * Root unless `source.subagent` or a top-level `parent_thread_id` says
   * otherwise. The `thread_spawn` parent wins when the two disagree, which
   * no file on 27 Nov 2026 did.
   */
  #lineageOf(payload: JsonRecord, own: SessionId): Lineage {
    const tally = this.#tally
    const source = payload['source']
    const subagent = isRecord(source) ? source['subagent'] : undefined
    const topParent = sessionIdOrNull(payload['parent_thread_id'])
    if (subagent === undefined && topParent === null) return { kind: 'root' }

    const spawn =
      isRecord(subagent) && isRecord(subagent['thread_spawn']) ? subagent['thread_spawn'] : null
    const spawnParent = spawn === null ? null : sessionIdOrNull(spawn['parent_thread_id'])
    if (spawnParent !== null && topParent !== null && spawnParent !== topParent) {
      tally.skip('parent_thread_id: two that disagree')
    }
    const parent = spawnParent ?? topParent

    let root = sessionIdOrNull(payload['session_id'])
    if (root === own) {
      tally.skip('session_id: a sub-agent naming itself as its run')
      root = null
    }

    return {
      kind: 'sub-agent',
      parent: parent === null ? ABSENT : readFact(parent),
      root: root === null ? ABSENT : readFact(root),
      agentType: agentTypeOf(subagent, spawn),
      depth: depthOf(spawn),
    }
  }

  #complete(): boolean {
    return (
      this.#metaSeen &&
      this.#model.kind === 'read' &&
      orFact(this.#metaCwd, this.#turnCwd).kind === 'read'
    )
  }

  #done(): boolean {
    return this.#complete() || this.#tally.full
  }
}

/** `thread_spawn.agent_role`, else the kind in `subagent.other`, else `subagent` itself if a string. */
function agentTypeOf(subagent: unknown, spawn: JsonRecord | null): Fact<string> {
  const role = spawn?.['agent_role']
  if (typeof role === 'string' && role.length > 0) return readFact(role)
  if (isRecord(subagent)) {
    const other = subagent['other']
    if (typeof other === 'string' && other.length > 0) return readFact(other)
  }
  if (typeof subagent === 'string' && subagent.length > 0) return readFact(subagent)
  return ABSENT
}

function depthOf(spawn: JsonRecord | null): Fact<number> {
  const depth = spawn?.['depth']
  return typeof depth === 'number' && Number.isInteger(depth) && depth >= 1
    ? readFact(depth)
    : ABSENT
}

/**
 * The head of a Codex rollout from its first lines. Reads at most `HEAD_LINES`
 * of them and stops early once it has every fact.
 */
export function readCodexHead(lines: Iterable<string>, path: CodexLogPath): SessionHead {
  return readHeadLines(lines, new CodexHeadReader(path))
}

/** The head of one Codex rollout, `rollout-<time>-<uuid>.jsonl`, read through `files`. */
export async function readCodexHeadFile(
  files: FileAccess,
  path: AbsPath,
  budget: number = HEAD_BYTES,
): Promise<HeadFile> {
  const at = codexLogPathOf(path)
  if (at === null) return { kind: 'unread', why: `${path} is not named as a Codex rollout is` }
  return readHeadFile(files, path, new CodexHeadReader(at), budget)
}
