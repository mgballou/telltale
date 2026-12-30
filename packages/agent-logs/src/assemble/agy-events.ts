/**
 * Turns parsed Antigravity (`agy`) events (`events/agy.ts`) into the calls of
 * a `RunSink` (`run-assembler.ts`), and reads what a step shows from its
 * arguments.
 *
 * - **Pairing is by position.** `agy` writes no call id. The `j`-th tool
 *   call of the `PLANNER_RESPONSE` at line `i` pairs with the `j`-th
 *   `GENERIC` or `ERROR_MESSAGE` line after it. The next `PLANNER_RESPONSE`
 *   or `USER_INPUT`, or the file's end, closes the calls still waiting: they
 *   stay unanswered (`endedAt: null`) and are never paired with a later
 *   result, which counts as a result with no call.
 * - **One `PLANNER_RESPONSE` is one API call**, `<session>:step:<i>`. A line
 *   with no `model` carries the file's last one. Before the first line that
 *   names one (2,770 lines; 30 transcripts name none at all), and for a
 *   `CHECKPOINT`, which never names one, the call is priced as the session's
 *   primary model, or `unpriced` when no call names a model.
 * - **A sub-agent joins its spawn by id:** `invoke_subagent`'s result names
 *   the child's conversation id (11 of 11 on this PC, 30 Nov 2026).
 *
 * - **A command's failure is its exit.** A `GENERIC` line can say `DONE` and carry an
 *   `exit_code`; `exit-rule.ts` says which exits are failures.
 *
 * On this PC on 30 Nov 2026 (106 transcripts from the last 30 days), 9,431 * of 9,438 calls paired; 5 were open at a file's end and 2 when a new
 * prompt came. No line of another type ever fell between a call and its
 * result.
 *
 * Written new. Pure: no Node built-ins, no clock reads.
 */

import type { AgyLogEvent } from '../events/agy.js'
import type { AbsPath, SessionId } from '../primitives.js'
import { absPath, isAbsolutePath, sessionId } from '../primitives.js'
import { toolCategoryOf } from '../step-rules.js'
import type { DiffStats, ToolCategory } from '../types/step.js'
import { agyDiffText } from './diff-text.js'
import type { RunSink, SessionState, StepFacts } from './run-assembler.js'
import { SESSION_PRIMARY_MODEL } from './run-assembler.js'

const SUMMARY_CHARS = 160

const oneLine = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > SUMMARY_CHARS ? `${flat.slice(0, SUMMARY_CHARS - 1)}…` : flat
}

type Args = Readonly<Record<string, unknown>>

const textAt = (args: Args, key: string): string | null => {
  const v = args[key]
  return typeof v === 'string' && v.length > 0 ? v : null
}

/** Lines of text; a closing newline ends the last line rather than starting another. */
const lineCount = (text: string | null): number =>
  text === null || text.length === 0 ? 0 : text.replace(/\n$/, '').split('\n').length

const baseName = (path: string): string => path.split(/[\\/]/).filter((p) => p.length > 0).at(-1) ?? path

function filesOf(args: Args): readonly AbsPath[] {
  const path = textAt(args, 'Path')
  return path !== null && isAbsolutePath(path) ? [absPath(path)] : []
}

function diffOf(rawToolName: string, args: Args): DiffStats {
  if (rawToolName === 'edit_file') {
    return { added: lineCount(textAt(args, 'Replacement')), removed: lineCount(textAt(args, 'Target')) }
  }
  if (rawToolName === 'write_file') return { added: lineCount(textAt(args, 'Content')), removed: 0 }
  return { added: 0, removed: 0 }
}

/** What an `agy` tool call shows, read from its arguments alone. */
export function agyStepFacts(rawToolName: string, category: ToolCategory, args: Args): StepFacts {
  const files = filesOf(args)
  const file = files[0] === undefined ? (textAt(args, 'Path') ?? '') : baseName(files[0])
  const none = { command: null, diffStats: null, queryOrUrl: null, background: false }
  switch (category) {
    case 'Read':
      return { ...none, summary: oneLine(`read ${file}`), filesTouched: files }
    case 'Command': {
      const command = textAt(args, 'CommandLine') ?? ''
      return {
        ...none,
        summary: oneLine(command.split('\n')[0] ?? command),
        filesTouched: files,
        command,
        background: args['IsDaemon'] === true,
      }
    }
    case 'Edit': {
      const verb = rawToolName === 'write_file' ? 'write' : 'edit'
      return { ...none, summary: oneLine(`${verb} ${file}`), filesTouched: files, diffStats: diffOf(rawToolName, args) }
    }
    case 'Web': {
      const query = textAt(args, 'query')
      return { ...none, summary: oneLine(`search ${query ?? ''}`), filesTouched: files, queryOrUrl: query }
    }
    case 'Agent': {
      const kind = textAt(args, 'TypeName') ?? 'agent'
      const role = textAt(args, 'Role')
      return { ...none, summary: oneLine(role === null ? `start ${kind}` : `start ${kind}: ${role}`), filesTouched: files }
    }
    case 'Other':
      return { ...none, summary: oneLine(rawToolName), filesTouched: files }
  }
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

/** The child conversation an `invoke_subagent` result names. */
const childOf = (text: string): SessionId | null => {
  const found = UUID.exec(text)?.[0]
  return found === undefined ? null : sessionId(found.toLowerCase())
}

interface OpenCall {
  readonly callId: string
  readonly rawToolName: string
}

interface FileState {
  model: string | null
  /** Calls of the last `PLANNER_RESPONSE` still waiting for a result, in order. */
  open: OpenCall[]
}

/** Feeds the `agy` events of a run's transcripts, one file at a time per session. */
export class AgyFeed {
  readonly #files = new Map<SessionState, FileState>()
  #unjoined = 0

  /** Calls closed with no result: interrupted turns and open tails. */
  get unjoinedCalls(): number {
    return this.#unjoined
  }

  #state(session: SessionState): FileState {
    let st = this.#files.get(session)
    if (st === undefined) {
      const head = session.file.head.model
      st = { model: head.kind === 'read' ? head.value : null, open: [] }
      this.#files.set(session, st)
    }
    return st
  }

  #close(st: FileState): void {
    this.#unjoined += st.open.length
    st.open = []
  }

  feed(sink: RunSink, session: SessionState, event: AgyLogEvent): void {
    const st = this.#state(session)
    const at = event.createdAt
    if (at !== null) sink.clock(session, at)
    const main = session.isRoot
    const apiCallId = `${session.id}:step:${String(event.stepIndex)}`

    switch (event.kind) {
      case 'user_input':
        this.#close(st)
        if (main && at !== null && event.source === 'USER_EXPLICIT' && event.text.trim().length > 0) {
          sink.typedTurn(session, apiCallId, at, event.text)
        }
        return
      case 'planner_response': {
        this.#close(st)
        if (event.model !== null) st.model = event.model
        if (event.usage !== null) {
          /* no model named yet in this file: price it as the session's primary model */
          sink.apiCall(session, { callId: apiCallId, model: st.model ?? SESSION_PRIMARY_MODEL, usage: event.usage }, at)
        }
        if (main && at !== null) sink.mainActivity(at)
        if (main && event.text !== null) sink.mainText(event.text)
        if (at === null) return
        for (const call of event.toolCalls) {
          /* `agy` ids repeat across sessions; the run needs them apart */
          const callId = `${session.id}:${call.callId}`
          const category = toolCategoryOf('agy', call.name)
          const folder = category === 'Command' ? textAt(call.args, 'Cwd') : null
          sink.toolCall(session, {
            callId,
            apiCallId,
            rawToolName: call.name,
            category,
            at,
            main,
            facts: agyStepFacts(call.name, category, call.args),
            ...(folder === null ? {} : { folder }),
            ...(sink.wantsDiff === true && category === 'Edit' ? { diffText: agyDiffText(call.name, call.args) } : {}),
          })
          st.open.push({ callId, rawToolName: call.name })
        }
        return
      }
      case 'generic':
      case 'error_message': {
        if (at === null) return
        const text = event.kind === 'generic' ? event.text : (event.text ?? event.error ?? '')
        const call = st.open.shift()
        /* no call waiting: a result with no call, never a later call's */
        const callId = call?.callId ?? `${session.id}:unpaired:${String(event.stepIndex)}`
        sink.toolResult(session, {
          callId,
          at,
          isError: event.kind === 'error_message' || event.isError,
          exitCode: event.kind === 'generic' ? event.exitCode : null,
          output: sink.keep === 'full' || sink.wantsOutput?.(callId) === true ? text : null,
          agentId: call?.rawToolName === 'invoke_subagent' ? childOf(text) : null,
        })
        if (main) sink.mainActivity(at)
        return
      }
      case 'checkpoint':
        session.compactCount += 1
        if (event.usage !== null) {
          sink.apiCall(session, { callId: apiCallId, model: SESSION_PRIMARY_MODEL, usage: event.usage }, at)
        }
        return
      case 'system_message':
        return
    }
  }

  /** The end of `session`'s file: calls still waiting stay unanswered. */
  end(_sink: RunSink, session: SessionState): void {
    const st = this.#files.get(session)
    if (st !== undefined) this.#close(st)
  }
}
