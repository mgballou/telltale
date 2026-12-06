// A plain readout of the reader's scan, in the shell's placeholder panel, until the
// Sources screen shows it on each row and in the top bar's status dot. It
// replaces the earlier head readout.
//
// Every reader event is also a `performance.mark('runs:reader-event')` carrying the
// event, and every reader note a `runs:reader-note`, so `app-check scan` reads the same
// stream the screen does, with the page's own times.

import type { ScanProgress, SourceId } from 'agent-logs'
import { useEffect, useState } from 'react'

import type { ReaderEvent, ScanId } from './reader/api'
import type { ReaderNote } from './reader/service'
import type { StartedReader } from './reader/start-reader'

interface Finished {
  readonly scanId: ScanId
  readonly outcome: 'done' | 'cancelled' | 'failed'
  readonly elapsedMs: number
  readonly error: string
}

interface ScanState {
  readonly scanId: ScanId | null
  readonly mode: 'incremental' | 'full' | null
  readonly progress: ReadonlyMap<SourceId, ScanProgress>
  readonly problems: number
  readonly indexVersion: number
  readonly finished: Finished | null
  readonly snapshot: Extract<ReaderNote, { kind: 'snapshot-loaded' }> | null
  readonly saved: Extract<ReaderNote, { kind: 'snapshot-saved' }> | null
  readonly settled: Extract<ReaderNote, { kind: 'scan-settled' }> | null
  readonly failure: string
}

const START: ScanState = {
  scanId: null,
  mode: null,
  progress: new Map(),
  problems: 0,
  indexVersion: 0,
  finished: null,
  snapshot: null,
  saved: null,
  settled: null,
  failure: '',
}

function withEvent(state: ScanState, event: ReaderEvent): ScanState {
  switch (event.kind) {
    case 'scan-started':
      return { ...state, scanId: event.scanId, mode: event.mode, progress: new Map(), problems: 0, finished: null }
    case 'scan-progress': {
      const progress = new Map(state.progress)
      progress.set(event.progress.sourceId, event.progress)
      return { ...state, progress }
    }
    case 'scan-problem':
      return { ...state, problems: state.problems + 1 }
    case 'scan-finished':
      return {
        ...state,
        scanId: null,
        indexVersion: event.indexVersion,
        finished: {
          scanId: event.scanId,
          outcome: event.outcome,
          elapsedMs: event.elapsed,
          error: event.error === undefined ? '' : JSON.stringify(event.error),
        },
      }
    case 'index-changed':
      return { ...state, indexVersion: event.indexVersion }
    default:
      return state
  }
}

function withNote(state: ScanState, note: ReaderNote): ScanState {
  switch (note.kind) {
    case 'snapshot-loaded':
      return { ...state, snapshot: note }
    case 'snapshot-saved':
      return { ...state, saved: note }
    case 'snapshot-failed':
      return { ...state, failure: note.why }
    case 'scan-settled':
      return { ...state, settled: note }
    case 'sources-loaded':
    case 'wsl-scanned':
    case 'records-held':
      return state
  }
}

const sum = (progress: ReadonlyMap<SourceId, ScanProgress>, pick: (p: ScanProgress) => number | null): number => {
  let n = 0
  for (const p of progress.values()) n += pick(p) ?? 0
  return n
}

const mb = (bytes: number): string => `${(bytes / 1_000_000).toFixed(1)} MB`

export function ScanReadout({ reader }: { readonly reader: StartedReader | null }) {
  const [state, setState] = useState<ScanState>(START)

  useEffect(() => {
    if (reader === null) return
    let live = true
    const stopEvents = reader.client.subscribe((event) => {
      performance.mark('runs:reader-event', { detail: event })
      if (live) setState((s) => withEvent(s, event))
    })
    const stopNotes = reader.onNote((note) => {
      if (live) setState((s) => withNote(s, note))
    })
    // A screen mounted mid-scan picks the scan up from its status (getScanStatus).
    void reader.client.getScanStatus({}).then((reply) => {
      if (!live || !reply.ok || reply.value === null) return
      const status = reply.value
      setState((s) => ({
        ...s,
        scanId: status.scanId,
        mode: status.mode,
        progress: new Map(status.progress.map((p) => [p.sourceId, p])),
        indexVersion: reply.meta.indexVersion,
      }))
    })
    return () => {
      live = false
      stopEvents()
      stopNotes()
    }
  }, [reader])

  if (reader === null) return null

  const rescan = (mode: 'incremental' | 'full'): void => {
    performance.mark('runs:rescan-clicked', { detail: { mode } })
    void reader.client.rescanSources({ sourceIds: null, mode })
  }
  const cancel = (): void => {
    const id = state.scanId
    if (id === null) return
    performance.mark('runs:cancel-clicked', { detail: { scanId: id } })
    void reader.client.cancelScan({ scanId: id }).then((reply) => {
      performance.mark('runs:cancel-replied', { detail: reply.ok ? { elapsed: reply.meta.elapsed } : { error: reply.error } })
    })
  }

  const scanning = state.scanId !== null
  const filesDone = sum(state.progress, (p) => p.filesDone)
  const filesTotal = sum(state.progress, (p) => p.filesTotal)
  const bytesDone = sum(state.progress, (p) => p.bytesDone)
  const runs = sum(state.progress, (p) => p.runsIndexed)
  const snap = state.snapshot
  const finished = state.finished

  return (
    <div
      className="mt-3 space-y-1"
      data-testid="scan-readout"
      data-state={scanning ? 'scanning' : (finished?.outcome ?? 'idle')}
      data-scan-id={state.scanId ?? finished?.scanId ?? ''}
      data-mode={state.mode ?? ''}
      data-files-done={filesDone}
      data-files-total={filesTotal}
      data-bytes-done={bytesDone}
      data-runs={runs}
      data-problems={state.problems}
      data-index-version={state.indexVersion}
      data-elapsed-ms={finished?.elapsedMs ?? ''}
      data-error={finished?.error ?? ''}
      data-index-runs={state.settled?.runs ?? snap?.runs ?? ''}
      data-snapshot-state={snap?.state ?? ''}
      data-snapshot-bytes={snap?.bytes ?? ''}
      data-snapshot-load-ms={snap === null ? '' : snap.readMs + snap.parseMs}
      data-snapshot-failure={state.failure}
    >
      <div data-testid="scan-status">
        {scanning
          ? `scanning (${state.mode ?? ''}): ${String(filesDone)} of ${String(filesTotal)} files, ${mb(bytesDone)}, ${String(runs)} runs`
          : finished !== null
            ? `scan ${finished.outcome} in ${(finished.elapsedMs / 1000).toFixed(1)} s, ${String(state.settled?.runs ?? runs)} runs, ${String(state.problems)} problems`
            : 'no scan yet'}
      </div>
      {snap !== null ? (
        <div data-testid="snapshot-status">
          {snap.state === 'none'
            ? 'no saved index yet'
            : `index loaded: ${mb(snap.bytes)}, ${String(snap.runs)} runs, ${String(snap.readMs + snap.parseMs)} ms`}
        </div>
      ) : null}
      {state.failure !== '' ? <div className="text-[var(--rx-fg)]">index not saved: {state.failure}</div> : null}
      <div className="flex gap-2 pt-1">
        <button
          type="button"
          data-testid="rescan"
          className="rounded-[var(--rx-radius-md)] border border-[var(--rx-border)] px-2 py-0.5 text-[var(--rx-fg)]"
          onClick={() => {
            rescan('incremental')
          }}
        >
          Rescan
        </button>
        <button
          type="button"
          data-testid="rescan-full"
          className="rounded-[var(--rx-radius-md)] border border-[var(--rx-border)] px-2 py-0.5 text-[var(--rx-fg)]"
          onClick={() => {
            rescan('full')
          }}
        >
          Full rescan
        </button>
        <button
          type="button"
          data-testid="cancel-scan"
          disabled={!scanning}
          className="rounded-[var(--rx-radius-md)] border border-[var(--rx-border)] px-2 py-0.5 text-[var(--rx-fg)] disabled:opacity-40"
          onClick={cancel}
        >
          Cancel
        </button>
      </div>
    </div>
  )
}
