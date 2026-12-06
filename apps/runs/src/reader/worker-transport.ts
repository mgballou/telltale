// The worker `Transport`: a call is `worker.postMessage(callMessage)`,
// a cancel is `worker.postMessage({ id, cancel: true })`, and events arrive as `message`
// events carrying `{ event }`. The bridge's own messages share the port; this ignores them.

import type { EventMessage, ReplyMessage, Transport } from './api'
import type { Port, PortEvent } from './bridge'
import { isEventMessage, isReplyMessage } from './wire'

export function workerTransport(worker: Port): Transport {
  return {
    send(message) {
      worker.postMessage(message, [])
    },
    onMessage(handler: (message: ReplyMessage | EventMessage) => void) {
      const listener = (event: PortEvent): void => {
        const data: unknown = event.data
        if (isEventMessage(data) || isReplyMessage(data)) handler(data)
      }
      worker.addEventListener('message', listener)
      return () => {
        worker.removeEventListener('message', listener)
      }
    },
  }
}
