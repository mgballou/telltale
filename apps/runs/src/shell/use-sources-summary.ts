// What the top bar's `Sources (n)` button shows: `getSourcesView`, fetched again on
// `sources-changed` and around each scan, and whether a scan is running, from the scan events
// and, for a shell mounted mid-scan, `getScanStatus`.

import { useEffect, useMemo, useState } from 'react'

import type { ReaderClient, SourcesView } from '../reader/api'
import { sourceDot } from './source-status'
import type { SourceDot } from './source-status'

export interface SourcesSummary {
  /** `SourcesView.sourceLabelCount`; 0 until the first reply. */
  readonly labelCount: number
  /** Each source label once, in the reader's order. */
  readonly labels: readonly string[]
  readonly dot: SourceDot
}

export function useSourcesSummary(client: ReaderClient | null): SourcesSummary {
  const [view, setView] = useState<SourcesView | null>(null)
  const [scanning, setScanning] = useState(false)

  useEffect(() => {
    if (client === null) return
    let live = true
    // Replies can land out of order; keep only the newest call's answer.
    let asked = 0
    // A scan event is newer news than a `getScanStatus` reply still on its way.
    let heard = false
    const refresh = (): void => {
      asked += 1
      const mine = asked
      void client.getSourcesView({}).then((reply) => {
        if (live && mine === asked && reply.ok) setView(reply.value)
      })
    }

    const stop = client.subscribe((event) => {
      switch (event.kind) {
        case 'scan-started':
          heard = true
          setScanning(true)
          refresh()
          return
        case 'scan-finished':
          heard = true
          setScanning(false)
          refresh()
          return
        case 'sources-changed':
          refresh()
          return
        default:
          return
      }
    })
    refresh()
    void client.getScanStatus({}).then((reply) => {
      if (live && !heard && reply.ok && reply.value !== null) setScanning(true)
    })
    return () => {
      live = false
      stop()
    }
  }, [client])

  const labels = useMemo(() => [...new Set(view?.sources.map((s) => s.label))], [view])
  return {
    labels,
    labelCount: view?.sourceLabelCount ?? 0,
    dot: sourceDot(view?.sources ?? [], scanning),
  }
}
