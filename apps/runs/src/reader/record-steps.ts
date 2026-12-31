// `getRecordSteps` and `getStepDetail`. Pure: the service keeps the
// open run's rows and each step's lines, and asks this module to check requests, page rows and
// shape a step's detail.
//
// A cursor names the next row, the run's files as the index knew them, and the window and
// sessions it pages, each folded to a short hash: the wire never carries a path.
// A cursor made before a file changed is `stale-cursor`; one sent with another window or
// another set of sessions is an invalid request.

import type { RunId, SessionId, Step } from 'agent-logs'
import { brand, instant, runId as runIdOf, sessionId as sessionIdOf, stepId as stepIdOf } from 'agent-logs'

import type { DateRangeValue, RecordRow, RecordStepsRequest, StepCursor, StepDetailRequest, StepPage } from './api'
import { isTime } from './index-view'
import { failedRowsOf } from './record-failures'
import type { Checked } from './wire'
import { brandOf, invalid, isObject } from './wire'

export const STEPS_LIMIT_MAX = 5000

/** A 53-bit hash (cyrb53) as base 36: short, and enough to tell two stamps or filters apart. */
export function hashOf(text: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 2654435761)
    h2 = Math.imul(h2 ^ c, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
}

/** The window and sessions a page is of, and whether it holds the failed steps alone. */
export interface RowFilter {
  readonly window: DateRangeValue | null
  readonly sessionIds: readonly SessionId[] | null
  readonly failedOnly?: boolean
}

export const WHOLE_RUN: RowFilter = { window: null, sessionIds: null }

export const filterKeyOf = (f: RowFilter): string =>
  hashOf(`${f.window === null ? '*' : `${String(f.window.start)}-${String(f.window.end)}`}|${f.sessionIds === null ? '*' : [...f.sessionIds].sort().join(',')}${f.failedOnly === true ? '|failed' : ''}`)

export const cursorOf = (offset: number, stamp: string, filter: RowFilter): StepCursor =>
  brand<string, 'StepCursor'>(`${String(offset)}.${hashOf(stamp)}.${filterKeyOf(filter)}`)

export interface ReadCursor {
  readonly offset: number
  readonly stampKey: string
  readonly filterKey: string
}

export function readCursor(cursor: string): ReadCursor | null {
  const m = /^(\d+)\.([0-9a-z]+)\.([0-9a-z]+)$/.exec(cursor)
  if (m === null) return null
  const offset = Number(m[1])
  return Number.isSafeInteger(offset) ? { offset, stampKey: m[2] ?? '', filterKey: m[3] ?? '' } : null
}

export function checkRecordStepsRequest(params: unknown): Checked<RecordStepsRequest> {
  if (!isObject(params)) return { ok: false, error: invalid('params', 'Expected an object') }
  const { runId, window, sessionIds, cursor, limit, failedOnly } = params
  if (typeof runId !== 'string' || runId.length === 0) return { ok: false, error: invalid('runId', 'Expected a run id') }
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > STEPS_LIMIT_MAX) {
    return { ok: false, error: invalid('limit', `Expected a whole number from 1 to ${String(STEPS_LIMIT_MAX)}`) }
  }
  if (window !== null && (!isObject(window) || !isTime(window['start']) || !isTime(window['end']) || window['start'] >= window['end'])) {
    return { ok: false, error: invalid('window', 'Expected null or { start, end } with start before end') }
  }
  if (sessionIds !== null && (!Array.isArray(sessionIds) || !sessionIds.every((s): s is string => typeof s === 'string' && s.length > 0))) {
    return { ok: false, error: invalid('sessionIds', 'Expected null or a list of session ids') }
  }
  if (failedOnly !== undefined && typeof failedOnly !== 'boolean') return { ok: false, error: invalid('failedOnly', 'Expected true or false') }
  if (cursor !== null && (typeof cursor !== 'string' || readCursor(cursor) === null)) {
    return { ok: false, error: invalid('cursor', 'Expected null or a cursor from an earlier page') }
  }
  return brandOf('runId', () => ({
    runId: runIdOf(runId),
    window: window === null ? null : { start: instant(Number(window['start'])), end: instant(Number(window['end'])) },
    sessionIds: sessionIds === null ? null : sessionIds.map((s) => sessionIdOf(s)),
    cursor: cursor === null ? null : brand<string, 'StepCursor'>(cursor),
    limit,
    ...(failedOnly === undefined ? {} : { failedOnly }),
  }))
}

export function checkStepDetailRequest(params: unknown): Checked<StepDetailRequest> {
  if (!isObject(params)) return { ok: false, error: invalid('params', 'Expected an object') }
  const { runId, stepId } = params
  if (typeof runId !== 'string' || runId.length === 0) return { ok: false, error: invalid('runId', 'Expected a run id') }
  if (typeof stepId !== 'string' || stepId.length === 0) return { ok: false, error: invalid('stepId', 'Expected a step id') }
  return brandOf('runId', () => ({ runId: runIdOf(runId), stepId: stepIdOf(stepId) }))
}

/**
 * The rows a filter keeps: those that start inside the window, of the sessions named. A wait
 * is the root session's (it is time the person took on the main stream), so it stays while
 * the root is named.
 */
export function rowsIn(rows: readonly RecordRow[], filter: RowFilter, rootSession: SessionId): readonly RecordRow[] {
  if (filter.failedOnly === true) return rowsIn(failedRowsOf(rows), { ...filter, failedOnly: false }, rootSession)
  if (filter.window === null && filter.sessionIds === null) return rows
  const sessions = filter.sessionIds === null ? null : new Set<string>(filter.sessionIds)
  const { window } = filter
  return rows.filter((row) => {
    const at = row.kind === 'step' ? row.step.startedAt : row.wait.startedAt
    if (window !== null && (at < window.start || at >= window.end)) return false
    if (sessions === null) return true
    return sessions.has(row.kind === 'step' ? row.step.sessionId : rootSession)
  })
}

export function pageOf(runId: RunId, rows: readonly RecordRow[], filter: RowFilter, offset: number, limit: number, stamp: string): StepPage {
  const page = rows.slice(offset, offset + limit)
  const next = offset + page.length
  return {
    runId,
    window: filter.window,
    rows: page,
    totalInWindow: rows.length,
    nextCursor: next < rows.length ? cursorOf(next, stamp, filter) : null,
  }
}

/** A step with its output and diff as read again from its lines. */
export function stepDetailOf(step: Step, output: string | null, diff: string | null): Step {
  const withOutput = { ...step, outputPreview: output ?? step.outputPreview ?? null }
  return withOutput.category === 'Edit' ? { ...withOutput, diffPreview: diff } : withOutput
}
