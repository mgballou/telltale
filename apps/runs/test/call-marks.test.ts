// The marks a check reads to see the record page's reader calls. Every id here is made up.

import { afterEach, describe, expect, it } from 'vitest'

import type { CallMessage, EventMessage, ReplyMessage, Transport } from '../src/reader/api'
import { CALL_MARK, markedTransport, PROGRESS_MARK } from '../src/reader/call-marks'

function fake(): { transport: Transport; sent: unknown[]; answer: (m: ReplyMessage | EventMessage) => void } {
  const sent: unknown[] = []
  const handlers = new Set<(m: ReplyMessage | EventMessage) => void>()
  return {
    sent,
    answer: (m) => {
      for (const h of handlers) h(m)
    },
    transport: {
      send: (m) => sent.push(m),
      onMessage: (h) => {
        handlers.add(h)
        return () => handlers.delete(h)
      },
    },
  }
}

const marks = (name: string): unknown[] => performance.getEntriesByName(name, 'mark').map((m) => (m as PerformanceMark).detail as unknown)
const call = (id: number, name: string, params: Record<string, unknown>): CallMessage => ({ id, call: name, params }) as unknown as CallMessage
const ok = (id: number, result: unknown): ReplyMessage => ({ id, ok: true, result, meta: { indexVersion: 1, scanning: false, elapsed: 7 } }) as unknown as ReplyMessage

afterEach(() => {
  performance.clearMarks()
})

describe('markedTransport', () => {
  it('passes every message through and marks each record call with its times and sizes', () => {
    const f = fake()
    const wrapped = markedTransport(f.transport)
    const heard: unknown[] = []
    wrapped.onMessage((m) => heard.push(m))
    wrapped.send(call(1, 'getRecordSteps', { runId: 'r-1', sessionIds: ['s-1'], cursor: null, limit: 1000, window: null }))
    wrapped.send(call(2, 'getIndexView', {}))
    expect(f.sent).toHaveLength(2)
    expect(marks(CALL_MARK)).toHaveLength(0)
    const pending = () => performance.getEntriesByType('mark').filter((m) => m.name.startsWith('runs:record-pending:'))
    const requests = pending()
    expect(requests).toHaveLength(1)
    f.answer(ok(1, { rows: [{}, {}] }))
    f.answer(ok(2, {}))
    expect(heard).toHaveLength(2)
    expect(pending()).toHaveLength(0)
    expect(marks(CALL_MARK)).toEqual([{ n: 1, call: 'getRecordSteps', runId: 'r-1', sessionIds: ['s-1'], ok: true, startedAt: requests[0]?.startTime, ms: expect.any(Number) as number, readerMs: 7, rows: 2 }])
  })

  it('marks a refusal, and each progress report of a run being opened', () => {
    const f = fake()
    const wrapped = markedTransport(f.transport)
    wrapped.onMessage(() => undefined)
    wrapped.send(call(3, 'getStepDetail', { runId: 'r-1', stepId: 'st-1' }))
    f.answer({ id: 3, ok: false, error: { kind: 'cancelled' } })
    f.answer({ event: { kind: 'record-progress', runId: 'r-1', bytesDone: 5, bytesTotal: 10 } } as unknown as EventMessage)
    expect(marks(CALL_MARK)).toMatchObject([{ call: 'getStepDetail', ok: false, sessionIds: null, rows: null }])
    expect(marks(PROGRESS_MARK)).toEqual([{ runId: 'r-1', bytesDone: 5, bytesTotal: 10 }])
  })
})
