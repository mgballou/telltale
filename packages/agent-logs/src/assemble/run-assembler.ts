/**
 * Builds one run from its root log and its sub-agent logs, one event at a time.
 *
 * The assembler is runner-neutral. A per-runner adapter (`claude-events.ts`,
 * `codex-events.ts`, `agy-events.ts`) turns each typed event into the calls
 * of `RunSink`: an API call's usage, a tool call, its result, a typed turn,
 * main-stream activity, a usage-limit hit.
 * The assembler joins and derives the rest: steps, turns, waits, idle gaps,
 * active time, sub-agent lanes and hour groups.
 *
 * In `summary` mode it keeps counts and running sums, plus the few records
 * that the derivations need: one per turn, one per spawn step, one per
 * sub-agent and one per API call (the `TranscriptLedger`, as in
 * `transcript.ts`). A tool call is dropped once its result arrives. In `full`
 * mode it also keeps every step for the record screen.
 *
 * Written new. A sub-agent joins the nearest spawn within 60 s.
 *
 * Pure: no Node built-ins, no clock reads.
 */

import { DeliveryTrace } from '../delivery/marks.js'
import { RunAssemblyError } from '../errors.js'
import { exitFailed } from '../exit-rule.js'
import type { AgyLogEvent } from '../events/agy.js'
import type { ClaudeLogEvent } from '../events/claude.js'
import type { CodexLogEvent } from '../events/codex.js'
import type { TokenSums } from '../pricing.js'
import { NO_USAGE, PRICES_VERSION, plusUsage, promptTokensOf } from '../pricing.js'
import type { AbsPath, Duration, Instant, RunId, SessionId, StepId } from '../primitives.js'
import { dollars, duration, instant, runId, stepId } from '../primitives.js'
import type { CostBreakdown, ModelCostPart, PricedCostPart } from '../rollups.js'
import { costBreakdownOf, costEstimateFromParts, priceCostPart, sumCostEstimates } from '../rollups.js'
import type { RunnerKind } from '../runner.js'
import { idleThreshold, shareCallTokens } from '../step-rules.js'
import type { AssistantRecord } from '../transcript.js'
import { TranscriptLedger } from '../transcript.js'
import type { FileFingerprint, ScanIndexEntry } from '../types/scan-index.js'
import type { Run, Session, SubAgent } from '../types/session.js'
import type { LogFile, Project } from '../types/source.js'
import type { DiffStats, IdleGap, Step, StepBase, ToolCategory, Turn, Wait } from '../types/step.js'
import type { CostEstimate, ModelCount, ModelTokens, UsageMeasurement } from '../types/usage.js'
import type { SessionHead } from '../head.js'
import { AgyFeed } from './agy-events.js'
import { feedClaudeEvent } from './claude-events.js'
import { CodexFeed, mergeCodexUsage } from './codex-events.js'
import type { Span, SubAgentGroup } from './spans.js'
import { ActivitySpans, groupByHour, overlapWith, packLanes, splitIdle } from './spans.js'

export type { SubAgentGroup } from './spans.js'

/* ----------------------------------------------------------------- types -- */

export interface RunAssemblerOptions {
  readonly sourceId: ScanIndexEntry['sourceId']
  readonly sourceLabel: string
  /** Resolved by the caller (worktree folding). */
  readonly project: Project
  /** 'summary' keeps counts and totals only, for the scan. 'full' keeps every Step, for the record. */
  readonly keep: 'summary' | 'full'
}

/** Stands for the mtime of a file that could not be read: no file has it, so the next scan reads it again. */
export const UNREAD_MTIME: Instant = instant(0)

export interface SessionFile {
  readonly head: SessionHead
  readonly file: LogFile
}

/** One time the runner stopped at a limit, in the log's own word for it. */
export interface LimitStop {
  readonly sessionId: SessionId
  /** Null when the line has no time. */
  readonly at: Instant | null
  /** Codex: a turn that ended `usage_limit_exceeded`. Claude Code: an API error marked `rate_limit`. */
  readonly kind: 'usage_limit' | 'rate_limit'
}

export interface LimitStops {
  /** In time order. */
  readonly stops: readonly LimitStop[]
  /** Why the run may hold stops the log does not state; null when the log would state each one. */
  readonly unknown: string | null
}

export interface RunRecord {
  readonly run: Run
  readonly subAgents: readonly SubAgent[]
  /** Every hour bucket; the UI decides when to show them. */
  readonly subAgentGroups: readonly SubAgentGroup[]
  readonly turns: readonly Turn[]
  /** Ordered by `startedAt`, then `sequenceIndex`. */
  readonly steps: readonly Step[]
  readonly waits: readonly Wait[]
  readonly idleGaps: readonly IdleGap[]
  readonly limitStops: LimitStops
  readonly costBreakdown?: CostBreakdown
  readonly costWithoutSteps?: { readonly cost: CostEstimate; readonly tokens: UsageMeasurement }
}

/**
 * The token conservation check: step shares plus
 * the tokens of calls with no tool call equal the run's deduplicated tokens,
 * and the sessions' own tokens add up to the run's.
 */
export interface TokenCheck {
  readonly runTokens: TokenSums
  readonly stepTokens: TokenSums
  readonly nonStepTokens: TokenSums
  readonly sessionTokens: TokenSums
  readonly holds: boolean
}

/** What an adapter knows about a tool call from its input alone. */
export interface StepFacts {
  readonly summary: string
  readonly filesTouched: readonly AbsPath[]
  readonly command: string | null
  readonly diffStats: DiffStats | null
  readonly queryOrUrl: string | null
  /** A spawn that returns at once while its sub-agent runs on. */
  readonly background: boolean
}

/** One session of the run as an adapter sees it. */
export interface SessionState {
  readonly id: SessionId
  readonly isRoot: boolean
  readonly file: SessionFile
  readonly parentId: SessionId | null
  readonly agentType: string | null
  readonly depth: number
  startedAt: number | null
  endedAt: number | null
  cwd: AbsPath | null
  entrypoint: string | null
  compactCount: number
  syntheticRows: number
  stepCount: number
  /**
   * What the spawn step that started this sub-agent names it by, when the
   * log gives no id to join on: Codex's `agent_path` ends in the
   * `spawn_agent` call's `task_name`. Set by the adapter.
   */
  spawnKey: string | null
}

export interface ToolCallInput {
  readonly callId: string
  readonly apiCallId: string
  readonly rawToolName: string
  readonly category: ToolCategory
  readonly at: Instant
  /** On the root's main stream: not a sidechain record, not a sub-agent file. */
  readonly main: boolean
  readonly facts: StepFacts
  /** The folder a command starts in, when its arguments name one. */
  readonly folder?: string
  /**
   * The shell command to look for delivery marks in, when it is not `facts.command`; `null` when
   * the log does not show one that surely ran.
   */
  readonly shell?: string | null
  /** True when `dropCall` may take the call back. */
  readonly provisional?: boolean
  /** For a spawn step, the key its sub-agent's `spawnKey` matches. */
  readonly spawnKey?: string
  /** An edit's change as diff text, set only when the sink `wantsDiff` (a step's detail). */
  readonly diffText?: string | null
}

export interface ToolResultInput {
  readonly callId: string
  readonly at: Instant
  /** The runner says the call failed. A command's exit is apart, in `exitCode`. */
  readonly isError: boolean
  /** A command's exit, when the log gives the number; `exitFailed` decides whether it is a failure. */
  readonly exitCode?: number | null
  readonly output: string | null
  /** The sub-agent a spawn's result names, when it names one. */
  readonly agentId: SessionId | null
}

/** The calls an event adapter makes. */
export interface RunSink {
  readonly keep: 'summary' | 'full'
  /** Asks the adapters for `ToolCallInput.diffText`; only `readStepDetail` sets it. */
  readonly wantsDiff?: boolean
  /** Whether a result's output is read in summary mode too, for the call it answers. */
  wantsOutput?(callId: string): boolean
  /** Any timestamped record of the session. */
  clock(session: SessionState, at: Instant): void
  /** One assistant record's usage. Records of one call merge by each column's max. */
  apiCall(session: SessionState, record: AssistantRecord, at: Instant | null): void
  toolCall(session: SessionState, call: ToolCallInput): void
  toolResult(session: SessionState, result: ToolResultInput): void
  /** Takes back a `provisional` call, answered or not: the log's own record of what it did replaces it. */
  dropCall(session: SessionState, callId: string): void
  /** A prompt a person typed, in the root session. */
  typedTurn(session: SessionState, id: string, at: Instant, text: string): void
  /** An assistant record or tool result on the root's main stream. */
  mainActivity(at: Instant): void
  /** Assistant text on the root's main stream, the candidate reply of the current turn. */
  mainText(text: string): void
  /** The runner stopped at a limit; a null `kind` is an error that may be one, with no word for what it was. */
  limitHit(session: SessionState, at: Instant | null, kind: LimitStop['kind'] | null): void
}

/** The events a run's adapters accept: one union per runner. */
export type RunEvent = ClaudeLogEvent | CodexLogEvent | AgyLogEvent

/**
 * The model of a call whose line names none, priced as its session's primary
 * model once the run settles (an `agy` `CHECKPOINT`). A session with no other call gives `'unpriced'`.
 */
export const SESSION_PRIMARY_MODEL = '<session primary model>'

/* -------------------------------------------------------------- internal -- */

interface CallMeta {
  readonly session: SessionState
  readonly at: number | null
  toolCalls: number
}

interface StepDraft {
  readonly callId: string
  readonly apiCallId: string
  readonly session: SessionState
  readonly arrival: number
  readonly rawToolName: string
  readonly category: ToolCategory
  readonly startedAt: number
  readonly main: boolean
  /** `null` in summary mode. */
  readonly facts: StepFacts | null
  readonly background: boolean
  readonly spawnKey: string | null
  readonly folder: string | null
  /** Kept until the result comes, for `exitFailed`. */
  command: string | null
  exitCode: number | null
  endedAt: number | null
  isError: boolean
  outputPreview: string | null
  agentId: SessionId | null
  /** Where the call's and the result's lines are, in full mode (`stepSources`). */
  readonly callAt: LineRange | null
  resultAt: LineRange | null
}

/** One line of a log file, by its bytes (no newline). */
export interface LineRange {
  readonly path: AbsPath
  readonly offset: number
  readonly length: number
}

/**
 * Where a step's call and result lines are, so its full output and diff can be read again.
 * Kept by the reader, never sent: the wire carries no path or offset.
 */
export interface StepSource {
  readonly runner: RunnerKind
  readonly callId: string
  /** The step's session file, shared by every step of it. */
  readonly session: SessionFile
  readonly call: LineRange
  readonly result: LineRange | null
}

interface TurnDraft {
  readonly id: string
  readonly index: number
  readonly startedAt: number
  /** The latest main-stream activity before this turn, from the root file. */
  readonly prevMain: number | null
  endedAt: number
  /** Kept for every turn in full mode, and for the first in summary mode (the title). */
  readonly preview: string
  reply: string | null
}

interface WaitDraft {
  readonly turn: TurnDraft
  readonly span: Span
}

interface SubAgentDraft {
  readonly state: SessionState
  readonly spawn: StepDraft | null
  readonly startedAt: number
  readonly endedAt: number
}

interface SessionTotals {
  tokens: TokenSums
  calls: number
  readonly models: Map<string, number>
  readonly modelTokens: Map<string, number>
  readonly parts: Map<string, ModelCostPart>
}

interface Settled {
  readonly runStart: number
  readonly runEnd: number
  readonly wall: Duration
  readonly waits: readonly WaitDraft[]
  readonly idle: readonly Span[]
  readonly active: Duration
  readonly subAgents: readonly SubAgentDraft[]
  readonly unmatchedSpawns: number
  readonly spawnTarget: ReadonlyMap<StepDraft, SessionId>
  readonly totals: ReadonlyMap<SessionState, SessionTotals>
  readonly runTotals: SessionTotals
  readonly tokensByModel: readonly ModelTokens[]
  readonly costs: ReadonlyMap<SessionState, readonly PricedCostPart[]>
  readonly callCosts: ReadonlyMap<string, PricedCostPart>
}

const SPAWN_MATCH_MS = 60_000
const PREVIEW_CHARS = 200
const OUTPUT_CHARS = 400
const UNTITLED = 'Untitled session'

const oneLine = (text: string, cap: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > cap ? `${flat.slice(0, cap - 1)}…` : flat
}

const totalOf = (t: TokenSums): number =>
  t.inputTokens +
  t.outputTokens +
  t.cacheReadTokens +
  t.cacheWrite5mTokens +
  t.cacheWrite1hTokens +
  (t.cacheWriteUnknownTokens ?? 0)

const sameUsage = (a: TokenSums, b: TokenSums): boolean =>
  a.inputTokens === b.inputTokens &&
  a.outputTokens === b.outputTokens &&
  a.cacheReadTokens === b.cacheReadTokens &&
  a.cacheWrite5mTokens === b.cacheWrite5mTokens &&
  a.cacheWrite1hTokens === b.cacheWrite1hTokens &&
  (a.cacheWriteUnknownTokens ?? 0) === (b.cacheWriteUnknownTokens ?? 0)

const measured = (t: TokenSums, calls: number): UsageMeasurement =>
  calls > 0 ? { kind: 'measured', tokens: t } : { kind: 'unmeasured', why: 'no token usage in log' }

/** Most calls first; a tie goes to the model with more tokens. */
const modelCountsOf = (t: SessionTotals | undefined): readonly ModelCount[] =>
  t === undefined
    ? []
    : [...t.models.entries()]
        .map(([model, calls]) => ({ model, calls, tokens: t.modelTokens.get(model) ?? 0 }))
        .sort((a, b) => b.calls - a.calls || b.tokens - a.tokens || a.model.localeCompare(b.model))
        .map(({ model, calls }) => ({ model, calls }))

/** Keep calls together only when future rates will apply identically. */
function addPricingPart(totals: SessionTotals, model: string, usage: TokenSums, at: number | null): void {
  const promptTokens = promptTokensOf(usage)
  // Rate changes are at UTC midnight. Keep exact prompt length so cutoffs can change too.
  const day = at === null ? undefined : instant(Math.floor(at / 86_400_000) * 86_400_000)
  const key = JSON.stringify([model, day, promptTokens, usage.fast, (usage.cacheWriteUnknownTokens ?? 0) > 0])
  const previous = totals.parts.get(key)
  const searches = (previous?.tokens.webSearchRequests ?? 0) + (usage.webSearchRequests ?? 0)
  const tokens: TokenSums = previous === undefined ? usage : {
    ...plusUsage(previous.tokens, usage),
    ...(usage.fast === true ? { fast: true } : {}),
    ...(searches > 0 ? { webSearchRequests: searches } : {}),
  }
  totals.parts.set(key, { model, tokens, promptTokens, ...(day === undefined ? {} : { at: day }) })
}

const emptyTotals = (): SessionTotals => ({
  tokens: NO_USAGE,
  calls: 0,
  models: new Map(),
  modelTokens: new Map(),
  parts: new Map(),
})

const emptyToolCounts = (): Record<ToolCategory, number> => ({
  Read: 0,
  Command: 0,
  Edit: 0,
  Web: 0,
  Agent: 0,
  Other: 0,
})

export function newSessionState(
  file: SessionFile,
  isRoot: boolean,
  parentId: SessionId | null,
  agentType: string | null,
  depth: number,
): SessionState {
  return {
    id: file.head.sessionId,
    isRoot,
    file,
    parentId,
    agentType,
    depth,
    startedAt: null,
    endedAt: null,
    cwd: file.head.cwd.kind === 'read' ? file.head.cwd.value : null,
    entrypoint: null,
    compactCount: 0,
    syntheticRows: 0,
    stepCount: 0,
    spawnKey: null,
  }
}

/** Adds `by` to `key`'s count, and forgets a key at zero. */
function count<K>(counts: Map<K, number>, key: K, by: number): void {
  const n = (counts.get(key) ?? 0) + by
  if (n > 0) counts.set(key, n)
  else counts.delete(key)
}

/* ------------------------------------------------------------- assembler -- */

export class RunAssembler implements RunSink {
  readonly keep: 'summary' | 'full'
  readonly runId: RunId
  readonly runner: RunnerKind
  readonly #options: RunAssemblerOptions
  readonly #root: SessionState
  readonly #sessions = new Map<SessionId, SessionState>()
  readonly #ledger = new TranscriptLedger()
  readonly #calls = new Map<string, CallMeta>()
  readonly #seenToolCalls = new Set<string>()
  readonly #pending = new Map<string, StepDraft>()
  readonly #provisional = new Map<string, { readonly draft: StepDraft; readonly files: readonly AbsPath[] }>()
  readonly #steps: StepDraft[] = []
  readonly #spawns: StepDraft[] = []
  readonly #spans = new ActivitySpans()
  readonly #turns: TurnDraft[] = []
  readonly #toolCounts = emptyToolCounts()
  /** How many calls touched each file, and used each tool: a dropped call takes its own back. */
  readonly #files = new Map<AbsPath, number>()
  readonly #tools = new Map<string, number>()
  readonly #delivery: DeliveryTrace
  #stepCount = 0
  #duplicateToolCalls = 0
  #orphanResults = 0
  #repeatedResults = 0
  #arrival = 0
  #lastMain: number | null = null
  #lastMainText: string | null = null
  readonly #limitStops: LimitStop[] = []
  #unnamedErrors = 0
  #codex: CodexFeed | null = null
  #agy: AgyFeed | null = null
  #settled: Settled | null = null
  #where: LineRange | null = null

  /** The root's head has lineage 'root'. Each sub-agent joins by its head's lineage.root. */
  constructor(root: SessionFile, options: RunAssemblerOptions) {
    if (root.head.lineage.kind === 'sub-agent') throw RunAssemblyError.notARoot(root.head.sessionId)
    this.#options = options
    this.keep = options.keep
    this.runner = root.file.runner
    this.#delivery = new DeliveryTrace(this.runner)
    this.runId = runId(`${root.file.runner}:${root.head.sessionId}`)
    this.#root = newSessionState(root, true, null, null, 0)
    this.#sessions.set(this.#root.id, this.#root)
  }

  /** Registers a sub-agent file before or after its spawn step appears. */
  addSession(session: SessionFile): void {
    const lineage = session.head.lineage
    if (lineage.kind !== 'sub-agent') throw RunAssemblyError.notASubAgent(session.head.sessionId)
    if (lineage.root.kind === 'read' && lineage.root.value !== this.#root.id) {
      throw RunAssemblyError.otherRun(session.head.sessionId, lineage.root.value, this.#root.id)
    }
    if (this.#sessions.has(session.head.sessionId)) return
    const parent = lineage.parent.kind === 'read' ? lineage.parent.value : this.#root.id
    const depth =
      lineage.depth.kind === 'read' ? lineage.depth.value : parent === this.#root.id ? 1 : 2
    const agentType = lineage.agentType.kind === 'read' ? lineage.agentType.value : null
    this.#sessions.set(
      session.head.sessionId,
      newSessionState(session, false, parent, agentType, depth),
    )
    this.#settled = null
  }

  #state(session: SessionId, runner: RunnerKind): SessionState {
    const state = this.#sessions.get(session)
    if (state === undefined) throw RunAssemblyError.unknownSession(session)
    if (this.runner !== runner) throw RunAssemblyError.otherRunner(runner, this.runner)
    this.#settled = null
    return state
  }

  /** One Claude Code event of `session`. */
  addEvent(session: SessionId, event: ClaudeLogEvent): void {
    const state = this.#state(session, 'claude_code')
    feedClaudeEvent(this, state, event)
    if (!state.isRoot || event.isSidechain) return
    if (event.kind === 'assistant') this.#delivery.turn(event.stopReason === 'end_turn' ? event.timestamp : null)
    else if (event.kind === 'user') this.#delivery.turn(null)
  }

  /** One Codex event of `session`, in file order. Call `endFile` after each file. */
  addCodexEvent(session: SessionId, event: CodexLogEvent): void {
    const state = this.#state(session, 'codex')
    this.#codex ??= new CodexFeed()
    this.#codex.feed(this, state, event)
    if (!state.isRoot) return
    if (event.kind === 'task_complete') this.#delivery.turn(event.limitExceeded ? null : event.timestamp)
    else if (event.kind === 'task_started' || event.kind === 'tool_call') this.#delivery.turn(null)
  }

  /** One Antigravity event of `session`, in file order. Call `endFile` after each file. */
  addAgyEvent(session: SessionId, event: AgyLogEvent): void {
    const state = this.#state(session, 'agy')
    this.#agy ??= new AgyFeed()
    this.#agy.feed(this, state, event)
  }

  /**
   * The end of `session`'s file. Codex adds the usage of an older rollout
   * that had no `token_usage_record`; Antigravity closes the calls still
   * waiting for a result. Claude Code needs nothing.
   */
  endFile(session: SessionId): void {
    const state = this.#sessions.get(session)
    if (state === undefined) throw RunAssemblyError.unknownSession(session)
    this.#settled = null
    this.#codex?.end(this, state)
    this.#agy?.end(this, state)
  }

  /* --------------------------------------------------------- the sink -- */

  clock(session: SessionState, at: Instant): void {
    session.startedAt = session.startedAt === null ? at : Math.min(session.startedAt, at)
    session.endedAt = session.endedAt === null ? at : Math.max(session.endedAt, at)
  }

  apiCall(session: SessionState, record: AssistantRecord, at: Instant | null): void {
    this.#ledger.add(record, this.runner === 'codex' ? mergeCodexUsage : undefined)
    if (!this.#calls.has(record.callId)) {
      this.#calls.set(record.callId, { session, at, toolCalls: 0 })
    }
  }

  toolCall(session: SessionState, call: ToolCallInput): void {
    if (this.#seenToolCalls.has(call.callId)) {
      this.#duplicateToolCalls += 1
      return
    }
    this.#seenToolCalls.add(call.callId)

    const meta = this.#calls.get(call.apiCallId)
    if (meta === undefined) {
      this.#calls.set(call.apiCallId, { session, at: call.at, toolCalls: 1 })
    } else {
      meta.toolCalls += 1
    }

    this.#stepCount += 1
    session.stepCount += 1
    this.#toolCounts[call.category] += 1
    count(this.#tools, call.rawToolName, 1)
    for (const file of call.facts.filesTouched) count(this.#files, file, 1)

    const shell = call.shell === undefined ? call.facts.command : call.shell
    if (shell !== null) this.#delivery.call(session.id, call.callId, shell, call.at, call.folder ?? null)

    const draft: StepDraft = {
      callId: call.callId,
      apiCallId: call.apiCallId,
      session,
      arrival: this.#arrival,
      rawToolName: call.rawToolName,
      category: call.category,
      startedAt: call.at,
      main: call.main,
      facts: this.keep === 'full' ? call.facts : null,
      background: call.facts.background,
      spawnKey: call.spawnKey ?? null,
      folder: call.folder ?? null,
      command: call.facts.command,
      exitCode: null,
      endedAt: null,
      isError: false,
      outputPreview: null,
      agentId: null,
      callAt: this.#where,
      resultAt: null,
    }
    this.#arrival += 1
    this.#pending.set(call.callId, draft)
    if (call.provisional === true) this.#provisional.set(call.callId, { draft, files: call.facts.filesTouched })
    if (this.keep === 'full') this.#steps.push(draft)
    if (call.category === 'Agent') this.#spawns.push(draft)
  }

  wantsOutput(callId: string): boolean {
    return this.keep === 'full' || this.#delivery.wants(callId)
  }

  toolResult(_session: SessionState, result: ToolResultInput): void {
    const draft = this.#pending.get(result.callId)
    if (draft === undefined) {
      if (this.#seenToolCalls.has(result.callId)) this.#repeatedResults += 1
      else this.#orphanResults += 1
      return
    }
    this.#pending.delete(result.callId)
    const exitCode = draft.category === 'Command' ? (result.exitCode ?? null) : null
    this.#delivery.result(result.callId, result.isError, result.output, result.at, exitCode)
    draft.endedAt = result.at
    draft.exitCode = exitCode
    draft.isError = result.isError || (exitCode !== null && exitFailed(draft.command ?? '', exitCode))
    draft.command = null
    draft.agentId = result.agentId
    draft.resultAt = this.#where
    if (this.keep === 'full' && result.output !== null) {
      draft.outputPreview = result.output.slice(0, OUTPUT_CHARS)
    }
    this.#spans.add(draft.startedAt, Math.max(draft.startedAt, result.at))
  }

  dropCall(session: SessionState, callId: string): void {
    const held = this.#provisional.get(callId)
    if (held === undefined) return
    const { draft, files } = held
    this.#provisional.delete(callId)
    this.#seenToolCalls.delete(callId)
    this.#pending.delete(callId)
    this.#delivery.drop(callId)
    const meta = this.#calls.get(draft.apiCallId)
    if (meta !== undefined) meta.toolCalls -= 1
    this.#stepCount -= 1
    session.stepCount -= 1
    this.#toolCounts[draft.category] -= 1
    count(this.#tools, draft.rawToolName, -1)
    for (const file of files) count(this.#files, file, -1)
    for (const list of [this.#steps, this.#spawns]) {
      const at = list.lastIndexOf(draft)
      if (at !== -1) list.splice(at, 1)
    }
  }

  typedTurn(session: SessionState, id: string, at: Instant, text: string): void {
    if (!session.isRoot) return
    this.#closeTurn()
    const index = this.#turns.length + 1
    this.#turns.push({
      id,
      index,
      startedAt: at,
      prevMain: this.#lastMain !== null && this.#lastMain < at ? this.#lastMain : null,
      endedAt: at,
      preview: this.keep === 'full' || index === 1 ? oneLine(text, PREVIEW_CHARS) : '',
      reply: null,
    })
    this.#spans.add(at, at)
    this.#lastMainText = null
  }

  mainActivity(at: Instant): void {
    this.#lastMain = this.#lastMain === null ? at : Math.max(this.#lastMain, at)
    this.#spans.add(at, at)
  }

  mainText(text: string): void {
    if (this.keep === 'full' && text.trim().length > 0) this.#lastMainText = text
  }

  limitHit(session: SessionState, at: Instant | null, kind: LimitStop['kind'] | null): void {
    if (kind === null) this.#unnamedErrors += 1
    else this.#limitStops.push({ sessionId: session.id, at, kind })
  }

  #limits(): LimitStops {
    const unknown =
      this.runner === 'agy'
        ? 'Antigravity logs do not state limit stops'
        : this.#unnamedErrors > 0
          ? 'The log holds an API error with no reason'
          : null
    return { stops: [...this.#limitStops].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)), unknown }
  }

  #closeTurn(): void {
    const open = this.#turns[this.#turns.length - 1]
    if (open === undefined) return
    if (this.#lastMain !== null && this.#lastMain > open.endedAt) open.endedAt = this.#lastMain
    if (this.keep === 'full' && this.#lastMainText !== null) open.reply = this.#lastMainText
  }

  /* ---------------------------------------------------------- results -- */

  /** Diagnostic counts that are not part of the record. */
  get diagnostics(): {
    readonly duplicateToolCalls: number
    /** A second result for a call already ended, as a repeated record pair writes. */
    readonly repeatedResults: number
    /** A result whose call this run never saw. */
    readonly orphanResults: number
    /** Calls no result ever answered; their steps end `null`. */
    readonly unansweredCalls: number
    /** Times the runner stopped at a limit. */
    readonly limitHits: number
    /** Codex fork lines passed over as the parent's copied history. */
    readonly copiedHistoryLines: number
    /** `agy` calls closed with no result by the next response, prompt or the file's end. */
    readonly unjoinedCalls: number
    readonly apiCalls: number
    readonly records: number
  } {
    return {
      duplicateToolCalls: this.#duplicateToolCalls,
      repeatedResults: this.#repeatedResults,
      orphanResults: this.#orphanResults,
      unansweredCalls: this.#pending.size,
      limitHits: this.#limitStops.length,
      copiedHistoryLines: this.#codex?.copiedLines ?? 0,
      unjoinedCalls: this.#agy?.unjoinedCalls ?? 0,
      apiCalls: this.#ledger.calls,
      records: this.#ledger.records,
    }
  }

  /**
   * Each session's primary model from its calls that name one, for the calls
   * that name none (`SESSION_PRIMARY_MODEL`).
   */
  #primaryModels(): ReadonlyMap<SessionState, string> {
    const counts = new Map<SessionState, SessionTotals>()
    for (const call of this.#ledger.entries()) {
      if (call.model === SESSION_PRIMARY_MODEL) continue
      const owner = this.#calls.get(call.callId)?.session ?? this.#root
      let t = counts.get(owner)
      if (t === undefined) {
        t = emptyTotals()
        counts.set(owner, t)
      }
      t.models.set(call.model, (t.models.get(call.model) ?? 0) + 1)
      t.modelTokens.set(call.model, (t.modelTokens.get(call.model) ?? 0) + totalOf(call.usage))
    }
    const primary = new Map<SessionState, string>()
    for (const [session, t] of counts) {
      const top = modelCountsOf(t)[0]
      if (top !== undefined) primary.set(session, top.model)
    }
    return primary
  }

  #modelOf(call: AssistantRecord, primary: ReadonlyMap<SessionState, string>): string {
    if (call.model !== SESSION_PRIMARY_MODEL) return call.model
    const owner = this.#calls.get(call.callId)?.session ?? this.#root
    return primary.get(owner) ?? 'unpriced'
  }

  /** The token conservation check, in either mode. */
  tokenCheck(): TokenCheck {
    const settled = this.#settle()
    let stepTokens = NO_USAGE
    let nonStepTokens = NO_USAGE
    for (const call of this.#ledger.entries()) {
      const k = this.#calls.get(call.callId)?.toolCalls ?? 0
      if (k === 0) {
        nonStepTokens = plusUsage(nonStepTokens, call.usage)
      } else {
        for (const share of shareCallTokens(call.usage, k)) stepTokens = plusUsage(stepTokens, share)
      }
    }
    let sessionTokens = NO_USAGE
    for (const t of settled.totals.values()) sessionTokens = plusUsage(sessionTokens, t.tokens)
    const runTokens = this.#ledger.tokens()
    return {
      runTokens,
      stepTokens,
      nonStepTokens,
      sessionTokens,
      holds:
        sameUsage(plusUsage(stepTokens, nonStepTokens), runTokens) &&
        sameUsage(sessionTokens, runTokens),
    }
  }

  /**
   * The line the next events come from, in full mode, so `stepSources` can say where each
   * step's call and result are. A feeder that never calls it gets an empty map.
   */
  at(line: LineRange | null): void {
    if (this.keep === 'full') this.#where = line
  }

  /** Where each step's call and result lines are, by step id; full mode only. */
  stepSources(): ReadonlyMap<StepId, StepSource> {
    const out = new Map<StepId, StepSource>()
    for (const d of this.#steps) {
      if (d.callAt === null) continue
      out.set(this.#stepIdOf(d), { runner: this.runner, callId: d.callId, session: d.session.file, call: d.callAt, result: d.resultAt })
    }
    return out
  }

  /** The full record. Throws if `keep === 'summary'`. */
  finish(): RunRecord {
    if (this.keep === 'summary') throw RunAssemblyError.summaryOnly()
    const settled = this.#settle()
    const steps = this.#buildSteps(settled)
    const withoutSteps: PricedCostPart[] = []
    let tokensWithoutSteps = NO_USAGE
    for (const [callId, part] of settled.callCosts) {
      if ((this.#calls.get(callId)?.toolCalls ?? 0) > 0) continue
      withoutSteps.push(part)
      tokensWithoutSteps = plusUsage(tokensWithoutSteps, part.tokens)
    }
    const run = this.#buildRun(settled)
    const subAgents = this.#buildSubAgents(settled)
    const turns = this.#turns.map(
      (t): Turn => ({
        id: t.id,
        sessionId: this.#root.id,
        index: t.index,
        startedAt: instant(t.startedAt),
        endedAt: instant(t.endedAt),
        previewText: t.preview,
        assistantReplyText: t.reply,
      }),
    )
    return {
      run,
      subAgents,
      subAgentGroups: groupByHour(subAgents),
      turns,
      steps,
      waits: this.#buildWaits(settled),
      idleGaps: this.#buildIdleGaps(settled),
      limitStops: this.#limits(),
      costBreakdown: costBreakdownOf([...settled.costs.values()].flat()),
      ...(withoutSteps.length === 0 ? {} : { costWithoutSteps: {
        cost: costEstimateFromParts(withoutSteps),
        tokens: measured(tokensWithoutSteps, withoutSteps.length),
      } }),
    }
  }

  /** The scan index row, in either mode. */
  summarize(fingerprints: ScanIndexEntry['fileFingerprints']): ScanIndexEntry {
    const settled = this.#settle()
    const run = this.#buildRun(settled)
    return {
      runId: run.id,
      sourceId: run.sourceId,
      sourceLabel: run.sourceLabel,
      projectId: run.projectId,
      projectName: this.#options.project.name,
      runner: run.runner,
      rootFilePath: this.#root.file.file.path,
      fileFingerprints: fingerprints,
      title: run.title,
      primaryModel: run.primaryModel,
      models: run.models,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      wallDuration: run.wallDuration,
      activeDuration: run.activeDuration,
      stepCount: run.stepCount,
      subAgentCount: run.subAgentCount,
      turnCount: run.turnCount,
      waitCount: run.waitCount,
      totalWaitDuration: run.totalWaitDuration,
      toolCounts: run.toolCounts,
      tokens: run.tokens,
      tokensByModel: settled.tokensByModel,
      tokensBySession: [...this.#sessions.values()].map((s) => [...(settled.totals.get(s)?.parts.values() ?? [])]),
      tokensTotal: run.tokensTotal,
      costEstimate: run.costEstimate,
      costBreakdown: costBreakdownOf([...settled.costs.values()].flat()),
      filesTouched: run.filesTouched,
      toolsUsed: [...this.#tools.keys()].sort(),
      delivery: this.#delivery.delivery(),
    }
  }

  /** Every file of the run as an index fingerprint, root first. */
  fingerprints(): readonly FileFingerprint[] {
    return [...this.#sessions.values()].map((s) => ({
      path: s.file.file.path,
      mtimeMs: s.file.file.mtimeMs,
      sizeBytes: s.file.file.sizeBytes,
      byteOffset: s.file.file.byteOffset,
    }))
  }

  /* ------------------------------------------------------- derivations -- */

  #settle(): Settled {
    if (this.#settled !== null) return this.#settled
    this.#closeTurn()

    const sessions = [...this.#sessions.values()]
    let runStart: number | null = null
    let runEnd: number | null = null
    for (const s of sessions) {
      if (s.startedAt !== null) runStart = runStart === null ? s.startedAt : Math.min(runStart, s.startedAt)
      if (s.endedAt !== null) runEnd = runEnd === null ? s.endedAt : Math.max(runEnd, s.endedAt)
    }
    const fallback = this.#root.file.file.mtimeMs
    const start = runStart ?? fallback
    const end = Math.max(runEnd ?? fallback, start)
    const wall = duration(end - start)
    const threshold = idleThreshold(wall)

    const { subAgents, unmatchedSpawns, spawnTarget } = this.#matchSubAgents(sessions)

    /* waits: prevEnd is the latest main-stream activity or sub-agent end before the turn */
    const subEnds = subAgents.map((s) => s.endedAt).sort((a, b) => a - b)
    const waits: WaitDraft[] = []
    for (const turn of this.#turns) {
      if (turn.index < 2) continue
      let prevEnd = turn.prevMain
      for (const e of subEnds) {
        if (e >= turn.startedAt) break
        prevEnd = prevEnd === null ? e : Math.max(prevEnd, e)
      }
      if (prevEnd !== null && turn.startedAt > prevEnd) {
        waits.push({ turn, span: { start: prevEnd, end: turn.startedAt } })
      }
    }

    /*
     * Activity: steps (added as results arrive), unanswered steps,
     * sub-agents and short waits, plus a point at each turn's prompt and each
     * main-stream record (added as they arrive) so a reply with no tool call
     * is not idle. A turn's own span is not activity: one prompt can keep a
     * run alive for a day of task notifications.
     */
    const spans = this.#spans
    for (const draft of this.#pending.values()) spans.add(draft.startedAt, draft.startedAt)
    for (const s of subAgents) spans.add(s.startedAt, s.endedAt)
    for (const w of waits) {
      if (w.span.end - w.span.start <= threshold) spans.add(w.span.start, w.span.end)
    }
    const { segments, idle } = splitIdle(spans.merged(), start, end, threshold)
    let busy = 0
    for (const seg of segments) busy += seg.end - seg.start
    let waitedInside = 0
    for (const w of waits) waitedInside += overlapWith(w.span, segments)

    /* tokens: each call once, owned by the session that first wrote it */
    const totals = new Map<SessionState, SessionTotals>()
    const runTotals = emptyTotals()
    const byModel = new Map<string, TokenSums>()
    const primary = this.#primaryModels()
    const costs = new Map<SessionState, PricedCostPart[]>()
    const callCosts = new Map<string, PricedCostPart>()
    for (const entry of this.#ledger.entries()) {
      const call = { ...entry, model: this.#modelOf(entry, primary) }
      const meta = this.#calls.get(call.callId)
      const owner = meta?.session ?? this.#root
      let t = totals.get(owner)
      if (t === undefined) {
        t = emptyTotals()
        totals.set(owner, t)
      }
      addPricingPart(t, call.model, call.usage, meta?.at ?? null)
      if (this.keep === 'full') {
        const part = priceCostPart({ model: call.model, tokens: call.usage, ...(meta?.at == null ? {} : { at: instant(meta.at) }) })
        callCosts.set(call.callId, part)
        const sessionCosts = costs.get(owner) ?? []
        sessionCosts.push(part)
        costs.set(owner, sessionCosts)
      }
      for (const target of [t, runTotals]) {
        target.tokens = plusUsage(target.tokens, call.usage)
        target.calls += 1
        target.models.set(call.model, (target.models.get(call.model) ?? 0) + 1)
        target.modelTokens.set(call.model, (target.modelTokens.get(call.model) ?? 0) + totalOf(call.usage))
      }
      byModel.set(call.model, plusUsage(byModel.get(call.model) ?? NO_USAGE, call.usage))
    }

    if (this.keep === 'summary') {
      for (const [session, total] of totals) costs.set(session, [...total.parts.values()].map(priceCostPart))
    }

    this.#settled = {
      runStart: start,
      runEnd: end,
      wall,
      waits,
      idle,
      active: duration(Math.max(0, busy - waitedInside)),
      subAgents,
      unmatchedSpawns,
      spawnTarget,
      totals,
      runTotals,
      tokensByModel: [...byModel.entries()]
        .map(([model, tokens]) => ({ model, tokens }))
        .sort((a, b) => totalOf(b.tokens) - totalOf(a.tokens) || a.model.localeCompare(b.model)),
      costs,
      callCosts,
    }
    return this.#settled
  }

  /**
   * Joins each sub-agent to its spawn step: by the agent id in the spawn's
   * result, else the nearest unclaimed spawn in its parent within 60 s.
   */
  #matchSubAgents(sessions: readonly SessionState[]): {
    readonly subAgents: readonly SubAgentDraft[]
    readonly unmatchedSpawns: number
    readonly spawnTarget: ReadonlyMap<StepDraft, SessionId>
  } {
    const subs = sessions.filter((s) => !s.isRoot)
    const claimed = new Map<StepDraft, SessionId>()
    const byAgent = new Map<SessionId, StepDraft>()
    for (const spawn of this.#spawns) {
      if (spawn.agentId !== null && !byAgent.has(spawn.agentId)) byAgent.set(spawn.agentId, spawn)
    }

    const startOf = (s: SessionState): number =>
      s.startedAt ??
      (s.file.head.startedAt.kind === 'read' ? s.file.head.startedAt.value : s.file.file.mtimeMs)

    const spawnOf = new Map<SessionState, StepDraft>()
    for (const s of subs) {
      const spawn = byAgent.get(s.id)
      if (spawn !== undefined && !claimed.has(spawn)) {
        claimed.set(spawn, s.id)
        spawnOf.set(s, spawn)
      }
    }
    /* by key: the earliest unclaimed spawn in the parent that names it */
    const byKey = subs
      .filter((s) => !spawnOf.has(s) && s.spawnKey !== null)
      .sort((a, b) => startOf(a) - startOf(b))
    for (const s of byKey) {
      const spawn = this.#spawns.find(
        (d) => !claimed.has(d) && d.spawnKey === s.spawnKey && d.session.id === s.parentId,
      )
      if (spawn !== undefined) {
        claimed.set(spawn, s.id)
        spawnOf.set(s, spawn)
      }
    }
    /*
     * Nearest within 60 s, for Claude Code and Antigravity. Not for Codex: a
     * Codex spawn names its child by key, and a guardian or review sub-agent
     * has no spawn step, so a nearby spawn would be the wrong one.
     */
    const unjoined =
      this.runner === 'codex'
        ? []
        : subs.filter((s) => !spawnOf.has(s)).sort((a, b) => startOf(a) - startOf(b))
    for (const s of unjoined) {
      const at = startOf(s)
      let best: StepDraft | null = null
      for (const spawn of this.#spawns) {
        if (claimed.has(spawn) || spawn.session.id !== s.parentId) continue
        const gap = Math.abs(spawn.startedAt - at)
        if (gap > SPAWN_MATCH_MS) continue
        if (best === null || gap < Math.abs(best.startedAt - at)) best = spawn
      }
      if (best !== null) {
        claimed.set(best, s.id)
        spawnOf.set(s, best)
      }
    }

    const subAgents = subs
      .map((s): SubAgentDraft => {
        const spawn = spawnOf.get(s) ?? null
        const own = startOf(s)
        const startedAt = spawn === null ? own : Math.min(own, spawn.startedAt)
        return { state: s, spawn, startedAt, endedAt: Math.max(s.endedAt ?? own, startedAt) }
      })
      .sort((a, b) => a.startedAt - b.startedAt || a.state.id.localeCompare(b.state.id))

    return { subAgents, unmatchedSpawns: this.#spawns.length - claimed.size, spawnTarget: claimed }
  }

  #buildSession(s: SessionState, settled: Settled): Session {
    const t = settled.totals.get(s)
    const models = modelCountsOf(t)
    const first = this.#turns[0]
    const startedAt = s.startedAt ?? settled.runStart
    return {
      id: s.id,
      runner: this.runner,
      sourceId: this.#options.sourceId,
      logFilePath: s.file.file.path,
      parentSessionId: s.parentId,
      cwd: s.cwd,
      projectId: this.#options.project.id,
      startedAt: instant(startedAt),
      endedAt: instant(Math.max(s.endedAt ?? startedAt, startedAt)),
      title: s.isRoot && first !== undefined && first.preview.length > 0 ? first.preview : UNTITLED,
      models,
      primaryModel: models[0]?.model ?? 'unknown',
      ownTokens: measured(t?.tokens ?? NO_USAGE, t?.calls ?? 0),
      ownCostEstimate: costEstimateFromParts(settled.costs.get(s) ?? []),
      isCompactCount: s.compactCount,
      syntheticRowCount: s.syntheticRows,
      entrypoint: s.entrypoint,
    }
  }

  #buildRun(settled: Settled): Run {
    const rootSession = this.#buildSession(this.#root, settled)
    const models = modelCountsOf(settled.runTotals)
    let totalWait = 0
    for (const w of settled.waits) totalWait += w.span.end - w.span.start
    return {
      id: this.runId,
      rootSession,
      projectId: this.#options.project.id,
      sourceId: this.#options.sourceId,
      sourceLabel: this.#options.sourceLabel,
      runner: this.runner,
      title: rootSession.title,
      primaryModel: models[0]?.model ?? 'unknown',
      models,
      startedAt: instant(settled.runStart),
      endedAt: instant(settled.runEnd),
      wallDuration: settled.wall,
      activeDuration: settled.active,
      turnCount: this.#turns.length,
      stepCount: this.#stepCount,
      /* SubAgent records plus spawns no file answered. */
      subAgentCount: settled.subAgents.length + settled.unmatchedSpawns,
      waitCount: settled.waits.length,
      totalWaitDuration: duration(totalWait),
      tokens: measured(settled.runTotals.tokens, settled.runTotals.calls),
      tokensTotal: totalOf(settled.runTotals.tokens),
      /* Sum of every session's own cost, so N in `$X+ (N unpriced)` counts sessions. */
      costEstimate: sumCostEstimates([...this.#sessions.values()].map((s) => costEstimateFromParts(settled.costs.get(s) ?? []))),
      toolCounts: { ...this.#toolCounts },
      filesTouched: [...this.#files.keys()].sort(),
    }
  }

  #buildSubAgents(settled: Settled): readonly SubAgent[] {
    const lanes = packLanes(settled.subAgents.map((s) => ({ start: s.startedAt, end: s.endedAt })))
    return settled.subAgents.map((s, i): SubAgent => {
      const t = settled.totals.get(s.state)
      return {
        id: s.state.id,
        parentRunId: this.runId,
        parentSessionId: s.state.parentId ?? this.#root.id,
        spawnStepId: s.spawn === null ? null : this.#stepIdOf(s.spawn),
        agentType: s.state.agentType,
        depth: s.state.depth,
        startedAt: instant(s.startedAt),
        endedAt: instant(s.endedAt),
        stepCount: s.state.stepCount,
        blocking: this.#isBlocking(s),
        lane: lanes[i] ?? 0,
        tokens: measured(t?.tokens ?? NO_USAGE, t?.calls ?? 0),
        costEstimate: costEstimateFromParts(settled.costs.get(s.state) ?? []),
      }
    })
  }

  /**
   * True when the parent made no steps of its own between the spawn step's
   * start and its end. A background spawn returns at once, so its
   * window runs to the sub-agent's end instead.
   */
  #isBlocking(sub: SubAgentDraft): boolean {
    const spawn = sub.spawn
    if (spawn === null) return false
    const spawnEnd = spawn.endedAt ?? spawn.startedAt
    const windowEnd = spawn.background ? Math.max(spawnEnd, sub.endedAt) : spawnEnd
    for (const step of this.#steps) {
      if (step.session !== spawn.session || step.apiCallId === spawn.apiCallId) continue
      if (step.startedAt > spawn.startedAt && step.startedAt <= windowEnd) return false
    }
    return true
  }

  #stepIdOf(draft: StepDraft): StepId {
    return stepId(`${draft.session.id}:${draft.callId}`)
  }

  #buildSteps(settled: Settled): readonly Step[] {
    const shares = new Map<string, { readonly tokens: readonly TokenSums[]; readonly cost: CostEstimate }>()
    const nextIndex = new Map<string, number>()
    const shareOf = (draft: StepDraft): { readonly share: TokenSums | null; readonly cost: CostEstimate } => {
      const call = this.#ledger.call(draft.apiCallId)
      const meta = this.#calls.get(draft.apiCallId)
      const j = nextIndex.get(draft.apiCallId) ?? 0
      nextIndex.set(draft.apiCallId, j + 1)
      if (call === undefined || meta === undefined || meta.toolCalls === 0) {
        return {
          share: null,
          cost: { kind: 'unmeasured', priceTableVersion: PRICES_VERSION, why: 'the API call carried no usage' },
        }
      }
      let split = shares.get(draft.apiCallId)
      if (split === undefined) {
        const part = settled.callCosts.get(draft.apiCallId)
        const priced = costEstimateFromParts(part === undefined ? [] : [part])
        split = {
          tokens: shareCallTokens(call.usage, meta.toolCalls),
          cost: priced.kind === 'priced' ? { ...priced, dollars: dollars(priced.dollars / meta.toolCalls) } : priced,
        }
        shares.set(draft.apiCallId, split)
      }
      return { share: split.tokens[j] ?? NO_USAGE, cost: split.cost }
    }

    /* shares go out in arrival order within a call, so the split never depends on timestamps */
    const byArrival = [...this.#steps].sort((a, b) => a.arrival - b.arrival)
    const priced = new Map<StepDraft, { readonly share: TokenSums | null; readonly cost: CostEstimate }>()
    for (const draft of byArrival) priced.set(draft, shareOf(draft))

    const ordered = [...this.#steps].sort((a, b) => a.startedAt - b.startedAt || a.arrival - b.arrival)
    return ordered.map((draft, i): Step => {
      const p = priced.get(draft) ?? { share: null, cost: costEstimateFromParts([]) }
      const facts = draft.facts
      const base: StepBase = {
        id: this.#stepIdOf(draft),
        callId: draft.callId,
        apiCallId: draft.apiCallId,
        sessionId: draft.session.id,
        sequenceIndex: i + 1,
        rawToolName: draft.rawToolName,
        startedAt: instant(draft.startedAt),
        endedAt: draft.endedAt === null ? null : instant(draft.endedAt),
        duration:
          draft.endedAt !== null && draft.endedAt >= draft.startedAt
            ? duration(draft.endedAt - draft.startedAt)
            : null,
        isError: draft.isError,
        filesTouched: facts?.filesTouched ?? [],
        summary: facts?.summary ?? draft.rawToolName,
        outputPreview: draft.outputPreview,
        tokenShare:
          p.share === null ? { kind: 'unmeasured', why: 'the API call carried no usage' } : { kind: 'measured', tokens: p.share },
        tokenShareTotal: p.share === null ? 0 : totalOf(p.share),
        costShare: p.cost,
      }
      switch (draft.category) {
        case 'Command':
          return {
            ...base,
            category: 'Command',
            command: facts?.command ?? '',
            ...(draft.folder === null ? {} : { folder: draft.folder }),
            ...(draft.exitCode === null ? {} : { exitCode: draft.exitCode }),
          }
        case 'Edit':
          return { ...base, category: 'Edit', diffStats: facts?.diffStats ?? { added: 0, removed: 0 } }
        case 'Web':
          return { ...base, category: 'Web', queryOrUrl: facts?.queryOrUrl ?? null }
        case 'Agent':
          return { ...base, category: 'Agent', spawnedSessionId: settled.spawnTarget.get(draft) ?? null }
        case 'Read':
          return { ...base, category: 'Read' }
        case 'Other':
          return { ...base, category: 'Other' }
      }
    })
  }

  #buildWaits(settled: Settled): readonly Wait[] {
    return settled.waits.map((w) => ({
      id: `${this.runId}:wait:${String(w.turn.index)}`,
      runId: this.runId,
      turnId: w.turn.id,
      startedAt: instant(w.span.start),
      endedAt: instant(w.span.end),
      duration: duration(w.span.end - w.span.start),
    }))
  }

  #buildIdleGaps(settled: Settled): readonly IdleGap[] {
    return settled.idle.map((gap, i) => ({
      id: `${this.runId}:idle:${String(i + 1)}`,
      runId: this.runId,
      startedAt: instant(gap.start),
      endedAt: instant(gap.end),
      duration: duration(gap.end - gap.start),
      includesWait: settled.waits.some((w) => overlapWith(w.span, [gap]) > 0),
    }))
  }
}
