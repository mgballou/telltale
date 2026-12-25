// The reader's worker, as a function of its port, so a test can run it over a
// `MessageChannel`. `reader.worker.ts` calls it with the worker's own `self`.
//
// One port carries two conversations: the API (`CallMessage` in; `ReplyMessage` and
// `EventMessage` out) and the bridge to the window (`bridge.ts`).

import type { ReaderEvent } from './api'
import { CopyStore } from 'agent-logs'
import type { Port } from './bridge'
import { workerBridge } from './bridge'
import { scanFiles } from './scan-files'
import { ReaderService } from './service'
import type { ReaderPorts } from './service'
import { readIncoming } from './wire'

export interface WorkerClocks {
  readonly clock: () => number
  readonly now: () => number
}

const defaultClocks: WorkerClocks = { clock: () => performance.now(), now: () => Date.now() }

/** Tests can supply a copy store; the app opens its own through the bridge. */
export function runReaderWorker(port: Port, clocks: WorkerClocks = defaultClocks, copies?: ReaderPorts['copies']): ReaderService {
  const bridge = workerBridge(port)
  let copyStore: ReturnType<NonNullable<ReaderPorts['copies']>> | null = null
  const appCopies: NonNullable<ReaderPorts['copies']> = copies ?? (() => {
    copyStore ??= bridge.storageRoot().then((root) => CopyStore.open(bridge.storageDisk, root)).catch((error: unknown) => {
      copyStore = null
      throw error
    })
    return copyStore
  })
  const service = new ReaderService({
    files: ({ signal, mode }) => scanFiles(bridge, { signal, acrossFiles: mode === 'full' }),
    host: bridge.host,
    store: bridge.store,
    emit: (event: ReaderEvent) => {
      port.postMessage({ event }, [])
    },
    note: (note) => {
      bridge.note(note)
    },
    clock: clocks.clock,
    now: clocks.now,
    sources: {
      config: bridge.config,
      opened: () => bridge.sources(),
      onOpened: (handler) => {
        bridge.onSources(handler)
      },
      openFolder: (path, runner) => bridge.openFolder(path, runner),
      closeFolder: (path) => bridge.closeFolder(path),
      defaults: () => bridge.defaults(),
    },
    wsl: bridge.wsl,
    copies: appCopies,
  })

  port.addEventListener('message', (event) => {
    const incoming = readIncoming(event.data)
    switch (incoming.kind) {
      case 'call':
        void service.handle(incoming.id, incoming.call, incoming.params).then((reply) => {
          port.postMessage(reply, [])
        })
        return
      case 'invalid':
        port.postMessage({ id: incoming.id, ok: false, error: incoming.error }, [])
        return
      // Every call this reader answers replies at once, so a cancel has nothing to stop.
      // A scan stops through `cancelScan`, not by cancelling `rescanSources`.
      case 'cancel':
      case 'unanswerable':
        return
    }
  })
  return service
}
