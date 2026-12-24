// Marks the record page's reader calls on the performance timeline, so a check on the built app
// reads outstanding paging and detail requests, `runs:record-call` replies and
// `runs:record-progress` reports. A mark holds ids, counts and times only.

import type { CallMessage, Transport } from './api.js'

export const CALL_MARK = 'runs:record-call'
export const PROGRESS_MARK = 'runs:record-progress'
const MARKED = new Set(['getRecordView', 'getRecordSteps', 'getStepDetail'])
/** Marks held before the oldest are dropped. */
const KEPT = 2000
let nextPendingMark = 0

const field = (value: unknown, key: string): unknown => (typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined)

function mark(name: string, detail: unknown): void {
  if (performance.getEntriesByName(name, 'mark').length >= KEPT) performance.clearMarks(name)
  performance.mark(name, { detail })
}

export function markedTransport(transport: Transport): Transport {
  const asked = new Map<number, { readonly message: CallMessage; readonly at: number; readonly pendingMark: string | null }>()
  function take(id: number) {
    const held = asked.get(id)
    if (held?.pendingMark != null) performance.clearMarks(held.pendingMark)
    asked.delete(id)
    return held
  }

  let n = 0
  return {
    send(message) {
      if ('call' in message && MARKED.has(message.call)) {
        const at = performance.now()
        let pendingMark: string | null = null
        if (message.call === 'getRecordSteps' || message.call === 'getStepDetail') {
          pendingMark = `runs:record-pending:${String(nextPendingMark++)}`
          performance.mark(pendingMark, { startTime: at, detail: { call: message.call, runId: field(message.params, 'runId') } })
        }
        asked.set(message.id, { message, at, pendingMark })
      }
      if ('cancel' in message) take(message.id)
      transport.send(message)
    },
    onMessage: (handler) =>
      transport.onMessage((message) => {
        if ('event' in message) {
          const e = message.event
          if (e.kind === 'record-progress') mark(PROGRESS_MARK, { runId: e.runId, bytesDone: e.bytesDone, bytesTotal: e.bytesTotal })
        } else {
          const held = take(message.id)
          if (held !== undefined) {
            n += 1
            const { params, call } = held.message
            const rows = message.ok ? field(message.result, 'rows') : undefined
            mark(CALL_MARK, {
              n,
              call,
              runId: field(params, 'runId') ?? null,
              sessionIds: field(params, 'sessionIds') ?? null,
              ok: message.ok,
              startedAt: held.at,
              ms: performance.now() - held.at,
              readerMs: message.ok ? message.meta.elapsed : null,
              rows: Array.isArray(rows) ? rows.length : null,
            })
          }
        }
        handler(message)
      }),
  }
}
