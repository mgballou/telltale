/**
 * The steps of Codex `exec` scripts in one file: made from the script's text, then replaced by
 * the log's own records of what it did. The rule is in `codex-events.ts`.
 *
 * Pure: no Node built-ins, no clock reads.
 */

import { isRecord } from '../head.js'
import type { Instant } from '../primitives.js'
import { instant } from '../primitives.js'
import { toolCategoryOf } from '../step-rules.js'
import { codexStepFacts, textAt } from './codex-facts.js'
import type { CodexAction, LoggedAs } from './codex-items.js'
import { loggedAs } from './codex-items.js'
import type { Script, ScriptCall } from './codex-script.js'
import { codexDiffText } from './diff-text.js'
import type { RunSink, SessionState, ToolCallInput } from './run-assembler.js'

/** How many scripts back a record may join. */
const SCRIPTS_KEPT = 256
const SCRIPT = 'exec'

interface Exec {
  readonly callId: string
  readonly apiCallId: string
  readonly at: Instant
  readonly turnId: string | null
  readonly callsWeb: boolean
  /** Its steps read from the script, until a record replaces them. */
  steps: { readonly callId: string; readonly logged: LoggedAs | 'script' | null }[]
  actionFailed: boolean
}

export interface ActionTimes {
  readonly turnId: string | null
  readonly startedAt: Instant
  readonly endedAt: Instant
}

export class ExecSteps {
  readonly #execs: Exec[] = []
  /** The scripts each command is written out in, until a record tells of it. */
  readonly #commands = new Map<string, Exec[]>()

  /** An `exec` line whose input is a script: one step for each call written in it. */
  begin(sink: RunSink, session: SessionState, exec: Pick<Exec, 'callId' | 'apiCallId' | 'at' | 'turnId'>, text: string, script: Script): void {
    const { calls } = script
    const steps = calls.length === 0 ? [this.#scriptStep(text)] : calls.map((call) => this.#callStep(sink, session, call, calls.length === 1))
    const kept: Exec = {
      ...exec,
      callsWeb: calls.length === 0 || calls.some((call) => toolCategoryOf('codex', call.name) === 'Web'),
      steps: steps.map((step, i) => ({ callId: stepIdOf(exec.callId, i), logged: calls.length === 0 ? 'script' : loggedAs(step.rawToolName) })),
      actionFailed: false,
    }
    this.#execs.push(kept)
    for (const call of calls) {
      const command = textAt(call.args, 'cmd')
      if (command === null) continue
      const written = this.#commands.get(command)
      if (written === undefined) this.#commands.set(command, [kept])
      else written.push(kept)
    }
    if (this.#execs.length > SCRIPTS_KEPT) this.#execs.shift()
    for (const [i, step] of steps.entries()) {
      sink.toolCall(session, { ...step, callId: stepIdOf(exec.callId, i), apiCallId: exec.apiCallId, at: exec.at, main: session.isRoot, provisional: true })
    }
  }

  #scriptStep(text: string): Pick<ToolCallInput, 'rawToolName' | 'category' | 'facts' | 'shell'> {
    return { rawToolName: SCRIPT, category: 'Command', facts: codexStepFacts(SCRIPT, 'Command', { input: text }, null), shell: null }
  }

  #callStep(sink: RunSink, session: SessionState, call: ScriptCall, only: boolean): Pick<ToolCallInput, 'rawToolName' | 'category' | 'facts' | 'shell' | 'folder' | 'diffText'> {
    const category = toolCategoryOf('codex', call.name)
    const command = textAt(call.args, 'cmd')
    // A command that is no literal shows as the script has it.
    const args = category === 'Command' && command === null && call.name !== 'write_stdin' ? { cmd: call.text } : call.args
    const folder = category === 'Command' ? (textAt(call.args, 'workdir') ?? (call.whole ? session.cwd : null)) : null
    return {
      rawToolName: call.name,
      category,
      facts: codexStepFacts(call.name, category, args, session.cwd),
      shell: only && call.certain && call.whole ? command : null,
      ...(folder === null ? {} : { folder }),
      ...(sink.wantsDiff === true && category === 'Edit' ? { diffText: codexDiffText(call.args) } : {}),
    }
  }

  /**
   * An output line, `true` when it answers a script. The script prints for all its calls, so each
   * step still read from its text gets the whole output, and its failure, which the log pins to none.
   */
  end(sink: RunSink, session: SessionState, callId: string, at: Instant, failed: boolean, output: () => string | null): boolean {
    const exec = this.#execs.findLast((e) => e.callId === callId)
    if (exec === undefined) return false
    for (const { callId: id } of exec.steps) {
      sink.toolResult(session, { callId: id, at, isError: failed, output: wanted(sink, id) ? output() : null, agentId: null })
    }
    if (failed && exec.steps.length === 0 && !exec.actionFailed) this.failure(sink, session, exec, at, output())
    return true
  }

  /** The step for a script that failed though no action of it did. */
  failure(sink: RunSink, session: SessionState, exec: Pick<Exec, 'callId' | 'apiCallId'>, at: Instant, output: string | null): void {
    const callId = `${exec.callId}:failed`
    const facts = { ...codexStepFacts(SCRIPT, 'Other', {}, null), summary: 'the script failed' }
    sink.toolCall(session, { callId, apiCallId: exec.apiCallId, rawToolName: SCRIPT, category: 'Other', at, main: session.isRoot, facts })
    sink.toolResult(session, { callId, at, isError: true, output, agentId: null })
  }

  /** A record of something done: its step, in place of those read from its script. */
  action(sink: RunSink, session: SessionState, action: CodexAction, callId: string, times: ActionTimes): boolean {
    const exec = this.#execOf(action, times)
    if (exec === null) return false
    const logged = loggedAs(action.tool)
    const replaced = exec.steps.filter((s) => s.logged === 'script' || s.logged === logged || (logged === 'action' && s.logged !== null))
    for (const step of replaced) sink.dropCall(session, step.callId)
    exec.steps = exec.steps.filter((s) => !replaced.includes(s))
    exec.actionFailed ||= action.failed
    emitAction(sink, session, action, callId, exec.apiCallId, times)
    return true
  }

  #execOf(action: CodexAction, times: ActionTimes): Exec | null {
    // Codex also records the searches its own server ran, which have a line of their own.
    const open = (e: Exec): boolean =>
      (e.turnId === null || times.turnId === null || e.turnId === times.turnId) && (action.category !== 'Web' || e.callsWeb)
    const command = action.facts.command ?? ''
    const written = this.#commands.get(command) ?? []
    const at = written.findLastIndex((e) => e.at <= times.startedAt && open(e))
    const [named] = at === -1 ? [] : written.splice(at, 1)
    return named ?? this.#execs.findLast((e) => e.at <= times.startedAt && open(e)) ?? this.#execs.find(open) ?? null
  }
}

/** The first step keeps the `exec` line's own id. */
const stepIdOf = (callId: string, i: number): string => (i === 0 ? callId : `${callId}:${String(i)}`)

const wanted = (sink: RunSink, callId: string): boolean => sink.keep === 'full' || sink.wantsOutput?.(callId) === true

/** Whether an `exec` output opens by saying its script failed. */
export function scriptFailed(output: unknown): boolean {
  const first: unknown = Array.isArray(output) ? output[0] : output
  const text = isRecord(first) ? first['text'] : first
  return typeof text === 'string' && text.startsWith('Script failed')
}

export function emitAction(sink: RunSink, session: SessionState, action: CodexAction, callId: string, apiCallId: string, times: ActionTimes): void {
  sink.toolCall(session, {
    callId,
    apiCallId,
    rawToolName: action.tool,
    category: action.category,
    at: times.startedAt,
    main: session.isRoot,
    facts: action.facts,
    ...(action.folder === null ? {} : { folder: action.folder }),
    ...(sink.wantsDiff === true && action.category === 'Edit' ? { diffText: action.diffText() } : {}),
  })
  sink.toolResult(session, {
    callId,
    at: times.endedAt,
    isError: action.failed,
    exitCode: action.exitCode,
    output: wanted(sink, callId) ? action.output() : null,
    agentId: action.agentId,
  })
}

/** When an action ran: its end as recorded, and its start that long before. */
export function actionTimes(turnId: string | null, startedAtMs: number | null, completedAtMs: number | null, lineAt: Instant, ranMs: number | null): ActionTimes {
  const ended = completedAtMs !== null && completedAtMs > 0 ? completedAtMs : lineAt
  // A refused command has a duration of zero, though someone was asked first.
  const started = ranMs !== null && ranMs > 0 ? ended - ranMs : (startedAtMs ?? ended)
  return { turnId, startedAt: instant(Math.max(0, Math.min(started, ended))), endedAt: instant(ended) }
}
