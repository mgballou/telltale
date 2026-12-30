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
/**
 * Codex stamps a line when it writes it, so an action can start just before its own script's
 * stamp. Within this long, a script that could have taken the action is taken to have done so.
 */
const STAMP_LAG_MS = 50

/** What a script's step stands for: the records that would tell of it, or the script itself. */
type Logged = LoggedAs | 'script' | null

interface Exec {
  readonly callId: string
  readonly apiCallId: string
  readonly at: Instant
  readonly turnId: string | null
  readonly callsWeb: boolean
  /** It has one step at most, so its failure can only be that step's. */
  readonly lone: boolean
  /** Reads its one command's exit from what it printed; `null` when it is not one command. */
  readonly exitIn: ((printed: string) => number | null) | null
  readonly logged: readonly Logged[]
  /** Its steps read from the script, until a record replaces them. */
  steps: { readonly callId: string; readonly logged: Logged }[]
  actionFailed: boolean
  /** When its output said it was over. */
  endedAt: Instant | null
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
    const only = calls.length === 1 ? calls[0] : undefined
    const logged = calls.length === 0 ? (['script'] as const) : steps.map((step) => loggedAs(step.rawToolName))
    const kept: Exec = {
      ...exec,
      lone: steps.length === 1,
      exitIn: only?.name === 'exec_command' ? exitReader(text.replace(only.text, '')) : null,
      logged,
      callsWeb: calls.length === 0 || calls.some((call) => toolCategoryOf('codex', call.name) === 'Web'),
      steps: logged.map((by, i) => ({ callId: stepIdOf(exec.callId, i), logged: by })),
      actionFailed: false,
      endedAt: null,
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
   * step still read from its text gets the whole output. The log pins a script's failure to none
   * of them, so only a lone call takes it; beside others, it has a step of its own.
   */
  end(sink: RunSink, session: SessionState, callId: string, at: Instant, ended: ScriptEnd, output: () => string | null): boolean {
    const exec = this.#execs.findLast((e) => e.callId === callId)
    if (exec === undefined) return false
    const failed = ended === 'failed'
    if (ended !== null) exec.endedAt = at
    for (const { callId: id } of exec.steps) {
      const text = exec.exitIn !== null || wanted(sink, id) ? output() : null
      const exitCode = text === null ? null : (exec.exitIn?.(text) ?? null)
      sink.toolResult(session, { callId: id, at, isError: failed && exec.lone, exitCode, output: text, agentId: null })
    }
    if (failed && !exec.actionFailed && !(exec.lone && exec.steps.length === 1)) this.failure(sink, session, exec, at, output())
    return true
  }

  /** The step for a script that failed though no action of it is known to have. */
  failure(sink: RunSink, session: SessionState, exec: Pick<Exec, 'callId' | 'apiCallId'>, at: Instant, output: string | null): void {
    const callId = failureIdOf(exec.callId)
    const facts = { ...codexStepFacts(SCRIPT, 'Other', {}, null), summary: 'the script failed' }
    sink.toolCall(session, { callId, apiCallId: exec.apiCallId, rawToolName: SCRIPT, category: 'Other', at, main: session.isRoot, facts, provisional: true })
    sink.toolResult(session, { callId, at, isError: true, output, agentId: null })
  }

  /** A record of something done: its step, in place of those read from its script. */
  action(sink: RunSink, session: SessionState, action: CodexAction, callId: string, times: ActionTimes): boolean {
    const exec = this.#execOf(action, times)
    if (exec === null) return false
    const logged = loggedAs(action.tool)
    const replaced = exec.steps.filter((s) => tellsOf(logged, s.logged))
    for (const step of replaced) sink.dropCall(session, step.callId)
    exec.steps = exec.steps.filter((s) => !replaced.includes(s))
    if (action.failed && !exec.actionFailed) {
      exec.actionFailed = true
      sink.dropCall(session, failureIdOf(exec.callId))
    }
    emitAction(sink, session, action, callId, exec.apiCallId, times)
    return true
  }

  /** The script that took an action. Every script here stands before the action's record in the file. */
  #execOf(action: CodexAction, { turnId, startedAt }: ActionTimes): Exec | null {
    const logged = loggedAs(action.tool)
    // Codex also records the searches its own server ran, which have a line of their own.
    const open = (e: Exec): boolean =>
      (e.turnId === null || turnId === null || e.turnId === turnId) && (action.category !== 'Web' || e.callsWeb)
    const begun = (e: Exec): boolean =>
      e.at <= startedAt || (e.at <= startedAt + STAMP_LAG_MS && e.logged.some((by) => tellsOf(logged, by)))
    const over = (e: Exec): boolean => e.endedAt !== null && e.endedAt < startedAt
    const running = (e: Exec): boolean => open(e) && begun(e) && !over(e)

    const written = this.#commands.get(action.facts.command ?? '') ?? []
    const fits = written.findLast(running) ?? written.findLast(open)
    if (fits !== undefined) {
      written.splice(written.lastIndexOf(fits), 1)
      return fits
    }
    return this.#execs.findLast(running) ?? this.#execs.findLast(open) ?? null
  }
}

/** Whether a record of one kind takes the place of a step read from the script. */
const tellsOf = (record: LoggedAs | null, step: Logged): boolean =>
  step === 'script' || step === record || (record === 'action' && step !== null)

/** The first step keeps the `exec` line's own id. */
const stepIdOf = (callId: string, i: number): string => (i === 0 ? callId : `${callId}:${String(i)}`)

const failureIdOf = (callId: string): string => `${callId}:failed`

const wanted = (sink: RunSink, callId: string): boolean => sink.keep === 'full' || sink.wantsOutput?.(callId) === true

/** How a script ended, or `null` when its output does not say, as while it still runs. */
export type ScriptEnd = 'completed' | 'failed' | null

/** What an `exec` output opens by saying of its script. */
export function scriptEnd(output: unknown): ScriptEnd {
  const first: unknown = Array.isArray(output) ? output[0] : output
  const text = isRecord(first) ? first['text'] : first
  if (typeof text !== 'string') return null
  return text.startsWith('Script failed') ? 'failed' : text.startsWith('Script completed') ? 'completed' : null
}

/**
 * Finds a command's exit where its script prints the command's result, as `text(r)` does. A
 * script that names only the result's `output` prints the command's own words, which may tell of
 * some other exit, so there the result must show whole. One that ran its command more than once
 * failed if any run did. The text can be cut short, so this does not parse it.
 */
function exitReader(script: string): (printed: string) => number | null {
  const outputAlone = /\boutput\b/.test(script) && !/\bexit_code\b/.test(script)
  return (printed) => {
    if (outputAlone && !/"output"\s*:/.test(printed)) return null
    const exits = [...printed.matchAll(/"exit_code"\s*:\s*(-?\d+)/g)].map((m) => Number(m[1]))
    return exits.find((exit) => exit !== 0) ?? exits[0] ?? null
  }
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
