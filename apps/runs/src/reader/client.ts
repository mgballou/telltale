// `readerClient(transport)`: the one interface the UI codes against.
// Each call is a `CallMessage` with an id unique to this client; its reply settles the
// call's promise. Aborting a call's signal sends a `CancelMessage` and settles the call
// as `cancelled` at once; a late reply for it is dropped. Events go to every subscriber.

import type { CallName, ReaderCalls, ReaderClient, ReaderEvent, Reply, ReplyMessage, Transport } from './api'
import { callMessage, cancelMessage, isEventMessage, isReplyMessage } from './wire'

type Settle = (reply: ReplyMessage) => void

export function readerClient(transport: Transport): ReaderClient {
  let nextId = 1
  const pending = new Map<number, Settle>()
  const subscribers = new Set<(event: ReaderEvent) => void>()

  transport.onMessage((message) => {
    if (isEventMessage(message)) {
      for (const handler of [...subscribers]) handler(message.event)
      return
    }
    if (!isReplyMessage(message)) return
    const settle = pending.get(message.id)
    if (settle === undefined) return
    pending.delete(message.id)
    settle(message)
  })

  function request<N extends CallName>(
    call: N,
    params: ReaderCalls[N]['params'],
    options?: { readonly signal?: AbortSignal },
  ): Promise<Reply<ReaderCalls[N]['result']>> {
    const signal = options?.signal
    if (signal?.aborted === true) return Promise.resolve({ ok: false, error: { kind: 'cancelled' } })
    const id = nextId
    nextId += 1
    return new Promise((resolve) => {
      const onAbort = (): void => {
        if (!pending.delete(id)) return
        transport.send(cancelMessage(id))
        resolve({ ok: false, error: { kind: 'cancelled' } })
      }
      pending.set(id, (reply) => {
        signal?.removeEventListener('abort', onAbort)
        if (!reply.ok) {
          resolve({ ok: false, error: reply.error })
          return
        }
        // The reply answers message `id`, which asked `call`: the reader typed it for that call,
        // and the wire cannot carry the type across.
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- see above
        resolve({ ok: true, value: reply.result as ReaderCalls[N]['result'], meta: reply.meta })
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      transport.send(callMessage(id, call, params))
    })
  }

  return {
    getIndexView: (params, options) => request('getIndexView', params, options),
    search: (params, options) => request('search', params, options),
    getProjectView: (params, options) => request('getProjectView', params, options),
    getProjectTrends: (params, options) => request('getProjectTrends', params, options),
    getDeliveryView: (params, options) => request('getDeliveryView', params, options),
    getDeliveryList: (params, options) => request('getDeliveryList', params, options),
    getRecordView: (params, options) => request('getRecordView', params, options),
    getRecordSteps: (params, options) => request('getRecordSteps', params, options),
    getStepDetail: (params, options) => request('getStepDetail', params, options),
    getShareSummary: (params, options) => request('getShareSummary', params, options),
    getCompareView: (params, options) => request('getCompareView', params, options),
    getSourcesView: (params, options) => request('getSourcesView', params, options),
    addSource: (params, options) => request('addSource', params, options),
    relabelSource: (params, options) => request('relabelSource', params, options),
    removeSource: (params, options) => request('removeSource', params, options),
    rescanSources: (params, options) => request('rescanSources', params, options),
    cancelScan: (params, options) => request('cancelScan', params, options),
    getScanStatus: (params, options) => request('getScanStatus', params, options),
    previewStoragePolicy: (params, options) => request('previewStoragePolicy', params, options),
    setStoragePolicy: (params, options) => request('setStoragePolicy', params, options),
    subscribe(handler) {
      subscribers.add(handler)
      return () => {
        subscribers.delete(handler)
      }
    },
  }
}
