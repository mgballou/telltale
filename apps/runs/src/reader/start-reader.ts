// Starts the reader in its web worker and returns the one client the UI uses. The
// window serves the worker's bridge with Tauri, and each reader note becomes a
// `performance.mark('runs:reader-note')` for a readout or a check to read.

import type { ReaderClient } from './api'
import { serveBridge } from './bridge'
import { markedTransport } from './call-marks'
import { readerClient } from './client'
import type { ReaderNote } from './service'
import { tauriServices } from './tauri-services'
import { workerTransport } from './worker-transport'

export interface StartedReader {
  readonly client: ReaderClient
  /** Hears the reader's notes (snapshot loaded or saved, scan settled). */
  onNote(handler: (note: ReaderNote) => void): () => void
}

export function startReader(): StartedReader {
  const worker = new Worker(new URL('./reader.worker.ts', import.meta.url), { type: 'module', name: 'reader' })
  const noteHandlers = new Set<(note: ReaderNote) => void>()
  serveBridge(worker, tauriServices(), (note) => {
    performance.mark('runs:reader-note', { detail: note })
    for (const handler of [...noteHandlers]) handler(note)
  })
  return {
    client: readerClient(markedTransport(workerTransport(worker))),
    onNote(handler) {
      noteHandlers.add(handler)
      return () => {
        noteHandlers.delete(handler)
      }
    },
  }
}
