// Made-up rows, views and replies for the record page's tests.

import { dollars, duration, instant, PRICES_VERSION, runId, sessionId, stepId } from 'agent-logs'
import type { Run, Session, Step, SubAgent, ToolCategory, Turn, Wait } from 'agent-logs'

import { failuresOf } from '../src/reader/record-failures'
import type { ReaderClient, RecordRow, RecordStepsRequest, RecordView, Reply, StepDetailRequest, StepPage, StepRow } from '../src/reader/api'

export const MIN = 60_000
export const T0 = Date.UTC(2026, 10, 20, 9, 0)
export const at = (m: number): number => T0 + m * MIN
export const ROOT = 'root-1'
export const META = { indexVersion: 1, scanning: false, elapsed: duration(1) }
export const PRICED = { kind: 'priced', dollars: dollars(0.012), priceTableVersion: PRICES_VERSION } as const
export const UNPRICED = { kind: 'unpriced', priceTableVersion: PRICES_VERSION, unpricedModels: ['made-up-model'], why: 'no published rate' } as const

export function stepRow(n: number, minute: number, category: ToolCategory = 'Read', more: Record<string, unknown> = {}): RecordRow {
  return {
    kind: 'step',
    step: {
      id: stepId(`s-${String(n)}`),
      callId: `c-${String(n)}`,
      apiCallId: `a-${String(n)}`,
      sessionId: sessionId(ROOT),
      sequenceIndex: n,
      rawToolName: category,
      startedAt: instant(at(minute)),
      endedAt: instant(at(minute) + 4200),
      duration: duration(4200),
      isError: false,
      filesTouched: [],
      summary: `made-up step ${String(n)}`,
      tokenShare: { kind: 'measured', tokens: { input: 1, output: 1, cacheRead: 12_902, cacheWrite5m: 0, cacheWrite1h: 0 } },
      tokenShareTotal: 12_904,
      costShare: PRICED,
      category,
      ...more,
    } as unknown as StepRow,
  }
}

export const wait = (id: string, from: number, to: number, turnId = 't-2'): Wait => ({ id, runId: runId('claude_code:run-1'), turnId, startedAt: instant(Math.round(at(from))), endedAt: instant(Math.round(at(to))), duration: duration(Math.round((to - from) * MIN)) })
export const waitRow = (w: Wait): RecordRow => ({ kind: 'wait', wait: w })

export const agent = (id: string, from: number, to: number, more: Partial<SubAgent> = {}): SubAgent =>
  ({ id: sessionId(id), parentSessionId: sessionId(ROOT), spawnStepId: null, agentType: null, startedAt: instant(at(from)), endedAt: instant(at(to)), stepCount: 1, blocking: false, lane: -1, ...more }) as unknown as SubAgent

export const turn = (id: string, minute: number, previewText: string): Turn => ({ id, sessionId: sessionId(ROOT), index: 0, startedAt: instant(at(minute)), endedAt: instant(at(minute)), previewText, assistantReplyText: null })

export interface ViewParts {
  readonly rows: readonly RecordRow[]
  readonly total?: number
  readonly nextCursor?: string | null
  readonly subAgents?: readonly SubAgent[]
  readonly waits?: readonly Wait[]
  readonly turns?: readonly Turn[]
  readonly wallMinutes?: number
  /** Every step of the run, when `rows` is only its first page. */
  readonly failed?: readonly Step[]
}

export function viewOf(p: ViewParts): RecordView {
  const waits = p.waits ?? p.rows.flatMap((r) => (r.kind === 'wait' ? [r.wait] : []))
  const wall = (p.wallMinutes ?? 60) * MIN
  const run = { id: runId('claude_code:run-1'), rootSession: { id: sessionId(ROOT) } as unknown as Session, startedAt: instant(T0), endedAt: instant(T0 + wall), wallDuration: duration(wall), stepCount: p.rows.filter((r) => r.kind === 'step').length, waitCount: waits.length } as unknown as Run
  return {
    run,
    playbackMode: 'short',
    subAgents: p.subAgents ?? [],
    subAgentGroups: [],
    waits,
    idleGaps: [],
    failures: failuresOf(p.failed ?? p.rows.flatMap((r) => (r.kind === 'step' ? [r.step as Step] : []))),
    limitStops: { stops: [], unknown: null },
    turns: p.turns ?? [],
    firstPage: { runId: run.id, window: null, rows: p.rows, totalInWindow: p.total ?? p.rows.length, nextCursor: p.nextCursor ?? null },
  } as unknown as RecordView
}

/** A client that answers pages and details from the given functions, and records what was asked. */
export function scripted(handlers: { readonly pages?: (req: RecordStepsRequest) => Reply<StepPage>; readonly detail?: (req: StepDetailRequest) => Reply<Step> }): { client: ReaderClient; asked: RecordStepsRequest[]; details: string[] } {
  const asked: RecordStepsRequest[] = []
  const details: string[] = []
  const none = { ok: false, error: { kind: 'internal', why: 'not scripted' } } as const
  const client = {
    getRecordSteps: (req: RecordStepsRequest) => {
      asked.push(req)
      return Promise.resolve(handlers.pages?.(req) ?? none)
    },
    getStepDetail: (req: StepDetailRequest) => {
      details.push(req.stepId)
      return Promise.resolve(handlers.detail?.(req) ?? none)
    },
    subscribe: () => () => undefined,
  } as unknown as ReaderClient
  return { client, asked, details }
}
