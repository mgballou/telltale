/**
 * Turns parsed Codex events (`events/codex.ts`) into the calls of a `RunSink`
 * (`run-assembler.ts`), and reads what a step shows from its arguments.
 *
 * What the rollouts on this PC showed on 30 Nov 2026 (846 files from the
 * last 30 days; keys, order and counts only):
 *
 * - **Usage follows its response.** A response's lines run reasoning, then
 *   message or tool calls, then one `token_usage_record`; the outputs of its
 *   calls come after that record. So a tool call belongs to the next usage
 *   record in its file: the adapter keys calls `<session>:r<n>`, and the
 *   `n`-th record takes the same key. No `response_id` repeated.
 * - **A fork copies its parent's history.** 255 sub-agents name a
 *   `subagent_history_start_ordinal`; their lines below that ordinal are the
 *   parent's, timestamps and call ids included (5,690 calls). They are
 *   passed over and counted.
 * - **A spawn names its child by task, not id.** `spawn_agent`'s output is
 *   `{ task_name }`; the child's `agent_path` ends in that name (190 of 190).
 *   That is the join (`spawnKey`). Guardian and review sub-agents (302) have
 *   no spawn step.
 * - 16 rollouts had no usage at all and none had only `token_count` usage;
 *   the fallback below is for older rollouts.
 *
 * Written new. Pure: no Node built-ins, no clock reads.
 */

import type { CodexLogEvent, CodexRawTokenUsage } from '../events/codex.js'
import { isRecord } from '../head.js'
import type { TokenSums } from '../pricing.js'
import type { AbsPath, Instant } from '../primitives.js'
import { absPath, isAbsolutePath, joinPath } from '../primitives.js'
import { isCodexTypedText, toolCategoryOf } from '../step-rules.js'
import type { AssistantRecord } from '../transcript.js'
import type { DiffStats, ToolCategory } from '../types/step.js'
import { codexDiffText } from './diff-text.js'
import type { RunSink, SessionState, StepFacts } from './run-assembler.js'

const SUMMARY_CHARS = 160

export function mergeCodexUsage(a: TokenSums, b: TokenSums): TokenSums {
  const write5m = Math.max(a.cacheWrite5mTokens, b.cacheWrite5mTokens)
  const write1h = Math.max(a.cacheWrite1hTokens, b.cacheWrite1hTokens)
  const writeUnknown = Math.max(a.cacheWriteUnknownTokens ?? 0, b.cacheWriteUnknownTokens ?? 0)
  const input = Math.max(
    a.inputTokens + a.cacheReadTokens + a.cacheWrite5mTokens + a.cacheWrite1hTokens + (a.cacheWriteUnknownTokens ?? 0),
    b.inputTokens + b.cacheReadTokens + b.cacheWrite5mTokens + b.cacheWrite1hTokens + (b.cacheWriteUnknownTokens ?? 0),
  )
  // Preserve reported writes if the two rows claim overlapping cache buckets.
  const remainingInput = input - write5m - write1h - writeUnknown
  const cacheRead = Math.min(remainingInput, Math.max(a.cacheReadTokens, b.cacheReadTokens))
  return {
    inputTokens: remainingInput - cacheRead,
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    cacheReadTokens: cacheRead,
    cacheWrite5mTokens: write5m,
    cacheWrite1hTokens: write1h,
    ...(writeUnknown > 0 ? { cacheWriteUnknownTokens: writeUnknown } : {}),
  }
}

const oneLine = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > SUMMARY_CHARS ? `${flat.slice(0, SUMMARY_CHARS - 1)}…` : flat
}

const firstLine = (text: string): string => text.trimStart().split('\n')[0] ?? ''

/**
 * Codex counts cached input inside `input_tokens`. The run keeps
 * them apart, so input here is the uncached, non-write share. Codex reports
 * cache writes without their retention window, so those tokens remain
 * explicitly unpriced until the log gives enough information to select a rate.
 */
export function codexTokenSums(raw: CodexRawTokenUsage): TokenSums {
  return {
    inputTokens: Math.max(0, raw.inputTokens - raw.cachedInputTokens - raw.cacheWriteInputTokens),
    outputTokens: raw.outputTokens,
    cacheReadTokens: raw.cachedInputTokens,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    ...(raw.cacheWriteInputTokens > 0 ? { cacheWriteUnknownTokens: raw.cacheWriteInputTokens } : {}),
  }
}

/* ---------------------------------------------------------------- facts -- */

type Args = Readonly<Record<string, unknown>>

/** A call's arguments as a record: JSON text is parsed, other text becomes `{ input }`. */
function argsOf(raw: string | Args | null): Args {
  if (raw === null) return {}
  if (typeof raw !== 'string') return raw
  try {
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed)) return parsed
  } catch {
    /* free text, as `exec` and `apply_patch` take */
  }
  return { input: raw }
}

const textAt = (args: Args, key: string): string | null => {
  const v = args[key]
  return typeof v === 'string' && v.length > 0 ? v : null
}

/** `cmd` or `command` as one line, whether a string or an argv list. */
function commandOf(args: Args): string | null {
  for (const key of ['cmd', 'command', 'input']) {
    const v = args[key]
    if (typeof v === 'string' && v.length > 0) return v
    if (Array.isArray(v) && v.every((p) => typeof p === 'string')) return v.join(' ')
  }
  return null
}

const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/

/** The files and line counts of an `apply_patch` body. */
function patchOf(patch: string, cwd: AbsPath | null): { readonly files: AbsPath[]; readonly diff: DiffStats } {
  const files: AbsPath[] = []
  let added = 0
  let removed = 0
  for (const line of patch.split('\n')) {
    const file = PATCH_FILE.exec(line)?.[1]?.trim()
    if (file !== undefined) {
      if (isAbsolutePath(file)) files.push(absPath(file))
      else if (cwd !== null) files.push(joinPath(cwd, file))
    } else if (line.startsWith('+') && !line.startsWith('+++')) added += 1
    else if (line.startsWith('-') && !line.startsWith('---')) removed += 1
  }
  return { files, diff: { added, removed } }
}

function pathsOf(args: Args, cwd: AbsPath | null): readonly AbsPath[] {
  const found: AbsPath[] = []
  for (const key of ['path', 'file_path']) {
    const v = textAt(args, key)
    if (v === null) continue
    if (isAbsolutePath(v)) found.push(absPath(v))
    else if (cwd !== null) found.push(joinPath(cwd, v))
  }
  return found
}

const baseName = (path: string): string => path.split(/[\\/]/).filter((p) => p.length > 0).at(-1) ?? path

/** What a Codex tool call shows, read from its arguments alone. */
export function codexStepFacts(
  rawToolName: string,
  category: ToolCategory,
  args: Args,
  cwd: AbsPath | null,
): StepFacts {
  const none = { command: null, diffStats: null, queryOrUrl: null, background: false }
  switch (category) {
    case 'Command': {
      const command = commandOf(args) ?? ''
      return { ...none, summary: oneLine(firstLine(command)), filesTouched: [], command }
    }
    case 'Edit': {
      const patch = textAt(args, 'input') ?? textAt(args, 'patch')
      if (patch !== null) {
        const { files, diff } = patchOf(patch, cwd)
        const names = files.map(baseName).join(', ')
        return { ...none, summary: oneLine(`edit ${names}`), filesTouched: files, diffStats: diff }
      }
      const files = pathsOf(args, cwd)
      return {
        ...none,
        summary: oneLine(`edit ${files.map(baseName).join(', ')}`),
        filesTouched: files,
        diffStats: { added: 0, removed: 0 },
      }
    }
    case 'Read': {
      const files = pathsOf(args, cwd)
      const target = files[0] === undefined ? (textAt(args, 'pattern') ?? '') : baseName(files[0])
      return { ...none, summary: oneLine(`${rawToolName} ${target}`), filesTouched: files }
    }
    case 'Web': {
      const query = textAt(args, 'query') ?? textAt(args, 'url')
      return { ...none, summary: oneLine(query === null ? 'web search' : `search ${query}`), filesTouched: [], queryOrUrl: query }
    }
    case 'Agent': {
      const kind = textAt(args, 'agent_type') ?? 'agent'
      const task = textAt(args, 'task_name')
      return {
        ...none,
        summary: oneLine(task === null ? `start ${kind}` : `start ${kind}: ${task}`),
        filesTouched: [],
        /* spawn_agent returns at once; the parent waits later with `wait_agent` */
        background: true,
      }
    }
    case 'Other':
      return { ...none, summary: oneLine(rawToolName), filesTouched: [] }
  }
}

/* ----------------------------------------------------------------- feed -- */

interface HeldUsage {
  readonly record: AssistantRecord
  readonly at: Instant | null
}

interface FileState {
  metaSeen: boolean
  historyStart: number | null
  model: string | null
  /** Usage records (or, in an old rollout, `token_count`s) seen: the index of the response now open. */
  responses: number
  readonly responseKeys: Map<string, string>
  sawUsageRecord: boolean
  /** `token_count` usage, kept until the file ends in case no `token_usage_record` comes. */
  readonly held: HeldUsage[]
  lastTotal: number | null
  lines: number
}

const lastSegment = (path: string | null): string | null => {
  if (path === null) return null
  const name = path.split('/').filter((p) => p.length > 0).at(-1)
  return name === undefined || name.length === 0 ? null : name
}

const outputText = (output: unknown): string | null => {
  if (output === null || output === undefined) return null
  if (typeof output === 'string') return output
  try {
    return JSON.stringify(output)
  } catch {
    return null
  }
}

/** Feeds the Codex events of a run's files, one file at a time per session. */
export class CodexFeed {
  readonly #files = new Map<SessionState, FileState>()
  #copied = 0

  /** Fork lines passed over as the parent's history. */
  get copiedLines(): number {
    return this.#copied
  }

  #state(session: SessionState): FileState {
    let st = this.#files.get(session)
    if (st === undefined) {
      const head = session.file.head.model
      st = {
        metaSeen: false,
        historyStart: null,
        model: head.kind === 'read' ? head.value : null,
        responses: 0,
        responseKeys: new Map(),
        sawUsageRecord: false,
        held: [],
        lastTotal: null,
        lines: 0,
      }
      this.#files.set(session, st)
    }
    return st
  }

  #openKey(session: SessionState, st: FileState): string {
    return `${session.id}:r${String(st.responses)}`
  }

  feed(sink: RunSink, session: SessionState, event: CodexLogEvent): void {
    const st = this.#state(session)
    st.lines += 1

    if (event.kind === 'session_meta') {
      /* A fork repeats its parent's on line 2; only the first is this file's. */
      if (st.metaSeen) return
      st.metaSeen = true
      st.historyStart = event.historyStartOrdinal
      session.spawnKey = lastSegment(event.agentPath)
      if (session.cwd === null && event.cwd !== null) session.cwd = event.cwd
      if (session.entrypoint === null && event.originator !== null) session.entrypoint = event.originator
      if (event.timestamp !== null) sink.clock(session, event.timestamp)
      return
    }
    if (st.historyStart !== null && event.ordinal !== null && event.ordinal < st.historyStart) {
      this.#copied += 1
      return
    }

    const at = event.timestamp
    if (at !== null) sink.clock(session, at)
    const main = session.isRoot

    switch (event.kind) {
      case 'turn_context':
        if (event.model !== null) st.model = event.model
        if (session.cwd === null && event.cwd !== null) session.cwd = event.cwd
        return
      case 'token_usage_record': {
        if (event.usage === null) return
        st.sawUsageRecord = true
        let key = event.responseId === null ? undefined : st.responseKeys.get(event.responseId)
        if (key === undefined) {
          key = this.#openKey(session, st)
          st.responses += 1
          if (event.responseId !== null) st.responseKeys.set(event.responseId, key)
        }
        sink.apiCall(session, { callId: key, model: st.model ?? 'unknown', usage: codexTokenSums(event.usage) }, at)
        if (main && at !== null) sink.mainActivity(at)
        return
      }
      case 'token_count': {
        if (st.sawUsageRecord || event.lastTokenUsage === null) return
        /* Codex writes the same count twice; a new total marks a new response. */
        const total = event.totalTokenUsage?.totalTokens ?? null
        if (total !== null && total === st.lastTotal) {
          const held = st.held.at(-1)
          if (held !== undefined) {
            st.held[st.held.length - 1] = {
              ...held,
              record: { ...held.record, usage: mergeCodexUsage(held.record.usage, codexTokenSums(event.lastTokenUsage)) },
            }
          }
          return
        }
        st.lastTotal = total
        st.held.push({
          record: { callId: this.#openKey(session, st), model: st.model ?? 'unknown', usage: codexTokenSums(event.lastTokenUsage) },
          at,
        })
        st.responses += 1
        return
      }
      case 'response_message':
        if (!main || at === null) return
        if (event.role === 'user') {
          if (isCodexTypedText(event.text) && event.text !== null) {
            sink.typedTurn(session, `${session.id}:turn:${String(event.ordinal ?? st.lines)}`, at, event.text)
          }
        } else if (event.role === 'assistant') {
          sink.mainActivity(at)
          if (event.text !== null) sink.mainText(event.text)
        }
        return
      case 'tool_call': {
        if (at === null) return
        const callId = event.callId ?? `${session.id}:call:${String(event.ordinal ?? st.lines)}`
        const category = toolCategoryOf('codex', event.name)
        const args = argsOf(event.arguments)
        const folder = category === 'Command' ? (textAt(args, 'workdir') ?? session.cwd) : null
        const spawnKey = category === 'Agent' ? textAt(args, 'task_name') : null
        sink.toolCall(session, {
          callId,
          apiCallId: this.#openKey(session, st),
          rawToolName: event.name,
          category,
          at,
          main,
          facts: codexStepFacts(event.name, category, args, session.cwd),
          ...(folder === null ? {} : { folder }),
          ...(spawnKey === null ? {} : { spawnKey }),
          ...(sink.wantsDiff === true && category === 'Edit' ? { diffText: codexDiffText(args) } : {}),
        })
        /* A web search has no output line; its call line says it completed. */
        if (event.payloadType === 'web_search_call') {
          sink.toolResult(session, { callId, at, isError: event.status === 'failed', output: null, agentId: null })
        }
        if (main) sink.mainActivity(at)
        return
      }
      case 'tool_output': {
        if (at === null || event.callId === null) return
        sink.toolResult(session, {
          callId: event.callId,
          at,
          isError: event.isError,
          output: sink.keep === 'full' || sink.wantsOutput?.(event.callId) === true ? outputText(event.output) : null,
          agentId: null,
        })
        if (main) sink.mainActivity(at)
        return
      }
      case 'task_complete':
        if (main && at !== null) sink.mainActivity(at)
        if (event.limitExceeded) sink.limitHit(session, at)
        return
      case 'task_started':
      case 'item_completed':
      case 'other':
        return
    }
  }

  /** The end of `session`'s file: an old rollout's `token_count` usage, if no record came. */
  end(sink: RunSink, session: SessionState): void {
    const st = this.#files.get(session)
    if (st === undefined) return
    if (!st.sawUsageRecord) for (const held of st.held) sink.apiCall(session, held.record, held.at)
    /* Keep the last cumulative count so an equal-total row appended on a later
       warm scan can still replace that call with its newly recorded buckets. */
    if (st.held.length > 1) st.held.splice(0, st.held.length - 1)
  }
}
