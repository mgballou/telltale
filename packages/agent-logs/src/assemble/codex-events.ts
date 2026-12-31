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
 * **What a script's `exec` shows.** Codex 0.167 and later send almost every call as one `exec`
 * whose input is JavaScript, and write an `item_completed` record for each action the script
 * took. The rule:
 *
 * - One step for each action recorded. Its command, folder, exit, files and output are the
 *   record's.
 * - Until a record comes, and for good in a log that keeps none, one step for each
 *   `tools.<name>(...)` written in the script, from its literal arguments alone
 *   (`codex-script.ts`), or one step for a script with none. The first record takes the place of
 *   these, save those for a tool Codex keeps no record of, such as `write_stdin`.
 * - Every step of a script carries the script's API call, so the call's tokens and cost split
 *   evenly over them and still add up to the run's.
 * - A record names its turn but not its `exec`, and can come after the script's output, as for a
 *   long command that later scripts poll. It joins the last `exec` of its turn that has its
 *   command written out and was running when it began, else the last with that command, else the
 *   last that was running, else the last of its turn. A line's stamp is when Codex wrote it, so
 *   an action can begin just before its script's; the script before, over by then, is not taken
 *   for it.
 * - With no record, a lone command takes the exit its script prints of it.
 * - A script that failed with no failed action gets one more step, which holds the error. With no
 *   record, a lone call takes the error itself; one of several is never blamed for it.
 * - A record that shares a direct call's id is that call's own and adds no step.
 *
 * Only a script with one call, plainly written and sure to run, gives a delivery mark without a
 * record: a link may be lost, never made up. An `exec` of plain shell text, as older versions
 * send, stays one command.
 *
 * Written new. Pure: no Node built-ins, no clock reads.
 */

import type { CodexLogEvent, CodexRawTokenUsage } from '../events/codex.js'
import { isRecord } from '../head.js'
import type { TokenSums } from '../pricing.js'
import type { Instant } from '../primitives.js'
import { isCodexTypedText, toolCategoryOf } from '../step-rules.js'
import type { AssistantRecord } from '../transcript.js'
import { ExecSteps, actionTimes, emitAction, scriptEnd } from './codex-exec.js'
import { argsOf, codexStepFacts, textAt } from './codex-facts.js'
import { codexActionOf, partsText } from './codex-items.js'
import { scriptOf } from './codex-script.js'
import { codexDiffText } from './diff-text.js'
import type { RunSink, SessionState } from './run-assembler.js'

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
  turnId: string | null
  readonly scripts: ExecSteps
  /** Calls with a line of their own, and what a record said of each. */
  readonly direct: Map<string, { readonly failed: boolean; readonly exitCode: number | null } | null>
}

const lastSegment = (path: string | null): string | null => {
  if (path === null) return null
  const name = path.split('/').filter((p) => p.length > 0).at(-1)
  return name === undefined || name.length === 0 ? null : name
}

const outputText = (output: unknown): string | null => {
  if (output === null || output === undefined) return null
  if (typeof output === 'string') return output
  if (Array.isArray(output) && output.every((part) => isRecord(part) && typeof part['type'] === 'string')) return partsText(output)
  try {
    return JSON.stringify(output)
  } catch {
    return null
  }
}

/** The exit a direct command's output opens with, above the line `Output:`. */
function statedExit(output: string | null): number | null {
  const head = output?.split(/^Output:/m, 1)[0] ?? ''
  const found = head === output ? undefined : /^(?:Process exited with code|Exit code:) (-?\d+)/m.exec(head)?.[1]
  if (found !== undefined) return Number(found)
  if (output?.startsWith('{') !== true) return null
  const code = argsOf(output)['metadata']
  return isRecord(code) && typeof code['exit_code'] === 'number' ? code['exit_code'] : null
}

/** Feeds the Codex events of a run's files, one file at a time per session. */
export class CodexFeed {
  readonly #files = new Map<SessionState, FileState>()
  readonly #lone: boolean
  #copied = 0

  /** `lone` reads single lines, for `readStepDetail`: a record needs no script to join. */
  constructor(options: { readonly lone?: boolean } = {}) {
    this.#lone = options.lone === true
  }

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
        turnId: null,
        scripts: new ExecSteps(),
        direct: new Map(),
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
        st.turnId = event.turnId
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
        const text = event.name === 'exec' && typeof event.arguments === 'string' ? event.arguments : null
        const script = text === null ? null : scriptOf(text)
        if (text !== null && script !== null) {
          const exec = { callId, apiCallId: this.#openKey(session, st), at, turnId: st.turnId }
          st.scripts.begin(sink, session, exec, text, script)
          if (main) sink.mainActivity(at)
          return
        }
        st.direct.set(callId, null)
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
          ...(event.name === 'write_stdin' ? { shell: null } : {}),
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
        if (main) sink.mainActivity(at)
        const { callId } = event
        const recorded = st.direct.get(callId)
        const ended = event.isError ? 'failed' : scriptEnd(event.output)
        if (recorded === undefined && st.scripts.end(sink, session, callId, at, ended, () => outputText(event.output))) return
        const output = sink.keep === 'full' || sink.wantsOutput?.(callId) === true ? outputText(event.output) : null
        if (this.#lone && ended === 'failed') st.scripts.failure(sink, session, { callId, apiCallId: this.#openKey(session, st) }, at, output)
        sink.toolResult(session, {
          callId,
          at,
          isError: event.isError || recorded?.failed === true,
          exitCode: recorded?.exitCode ?? statedExit(output),
          output,
          agentId: null,
        })
        return
      }
      case 'item_completed': {
        if (at === null) return
        const action = codexActionOf(event.item, session.cwd)
        if (action === null) return
        if (action.id !== null && st.direct.has(action.id)) {
          st.direct.set(action.id, { failed: action.failed, exitCode: action.exitCode })
          return
        }
        const callId = action.id ?? `${session.id}:item:${String(event.ordinal ?? st.lines)}`
        const times = actionTimes(event.turnId, event.startedAtMs, event.completedAtMs, at, action.ranMs)
        if (this.#lone) emitAction(sink, session, action, callId, this.#openKey(session, st), times)
        else if (st.scripts.action(sink, session, action, callId, times) && main) sink.mainActivity(at)
        return
      }
      case 'task_complete':
        if (main && at !== null) sink.mainActivity(at)
        if (event.limitExceeded) sink.limitHit(session, at, 'usage_limit')
        return
      case 'task_started':
        st.turnId = event.turnId
        return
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
