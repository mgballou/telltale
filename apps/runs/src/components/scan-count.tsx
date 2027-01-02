// What a running scan has done so far, in words, under "Scanning logs…" on the Index:
//
//   Finding logs…
//   1,204 of 5,310 logs opened, more being found · 310 runs ready
//   1,204 of 12,972 logs opened · 310 runs ready
//   12,972 logs opened · 9,310 runs ready
//   10,000 runs ready. Saving the index… 2 s
//
// A rescan of an index that is already there looks for changes, and its runs are all on screen:
//
//   1,204 of 12,972 logs checked
//
// It listens to `scan-progress` itself, so ten events a second draw this line and not the screen.

import type { ScanProgress, SourceId } from 'agent-logs'
import { useEffect, useRef, useState } from 'react'

import { formatCount } from '@/components/SourcesTable'

import type { ReaderClient } from '../reader/api'

/** The latest progress of each source in the scan; `null` for one not heard of yet. */
export type ScanSoFar = ReadonlyMap<SourceId, ScanProgress | null>

export const SO_FAR_TEXT = 'Totals are not final until the scan ends'

const runsText = (n: number): string => `${formatCount(n)} ${n === 1 ? 'run' : 'runs'} ready`

/**
 * `full` is a first scan, or one that starts over. `savingMs` is how long the last step has run:
 * it has nothing to count, so the time shows it is alive.
 */
export function scanCountText(scan: ScanSoFar, full = true, savingMs = 0): string {
  let opened = 0
  let found = 0
  let runs = 0
  let finding = false
  let reading = false
  for (const p of scan.values()) {
    opened += p?.filesDone ?? 0
    found += p?.filesTotal ?? 0
    runs += p?.runsIndexed ?? 0
    if (p?.filesTotal == null) finding = true
    else if (p.bytesTotal === null || p.bytesDone < p.bytesTotal) reading = true
  }
  if (found === 0 && finding) return 'Finding logs…'
  if (!finding && !reading) return `${full ? `${runsText(runs)}. ` : ''}Saving the index…${savingMs < 1000 ? '' : ` ${String(Math.floor(savingMs / 1000))} s`}`
  const count = opened < found || finding ? `${formatCount(opened)} of ${formatCount(found)}` : formatCount(opened)
  return `${count} logs ${full ? 'opened' : 'checked'}${finding ? ', more being found' : ''}${full ? ` · ${runsText(runs)}` : ''}`
}

/**
 * Drawn only while a scan runs. Empty until the reader says what the scan covers. `besideTotals`
 * adds that the totals on screen are not final, when the scan is a full one.
 */
export function ScanCount({ client, besideTotals }: { readonly client: ReaderClient | null; readonly besideTotals: boolean }) {
  const [scan, setScan] = useState<ScanSoFar>(new Map())
  const [full, setFull] = useState(false)
  /** When progress last came. Taken on arrival: a busy window can run an effect a second late. */
  const heardAt = useRef(0)

  useEffect(() => {
    if (client === null) return
    let live = true
    const stop = client.subscribe((event) => {
      if (event.kind === 'scan-started' || event.kind === 'scan-progress') heardAt.current = performance.now()
      if (event.kind === 'scan-started') {
        setFull(event.mode === 'full')
        setScan(new Map(event.sourceIds.map((id) => [id, null])))
      } else if (event.kind === 'scan-progress') setScan((was) => new Map(was).set(event.progress.sourceId, event.progress))
    })
    void client.getScanStatus({}).then((reply) => {
      if (!live || !reply.ok || reply.value === null) return
      const { mode, progress } = reply.value
      setFull(mode === 'full')
      if (heardAt.current === 0) heardAt.current = performance.now()
      // An event is newer news than this reply, so what was heard stays.
      setScan((was) => new Map(progress.map((p) => [p.sourceId, was.get(p.sourceId) ?? p])))
    })
    return () => {
      live = false
      stop()
    }
  }, [client])

  // Progress stops when the last run is in, and the save still takes a while on a large index.
  const [still, setStill] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => {
      setStill(performance.now() - heardAt.current)
    }, 500)
    return () => {
      clearInterval(timer)
      setStill(0)
    }
  }, [scan])

  return scan.size === 0 ? null : (
    <>
      <span className="tabular-nums" data-testid="scan-count">
        {scanCountText(scan, full, still)}
      </span>
      {besideTotals && full ? <span data-testid="galaxy-so-far">{SO_FAR_TEXT}</span> : null}
    </>
  )
}
