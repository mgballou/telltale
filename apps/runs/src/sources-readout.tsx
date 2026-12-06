// A plain readout of the sources, under the scan readout, until the Sources screen
// replaces it. It lists `getSourcesView` and offers the three source calls through a
// path, a label and a source id typed in, so `app-check sources-api` drives the real reader
// the way the screen will.
//
// Each view it fetches is also a `performance.mark('runs:sources-view')` carrying the view,
// and each reply a `runs:sources-reply` carrying the call and its reply, so the check reads
// the same answers the readout shows, with the page's own times.

import { absPath, isAbsolutePath, sourceId } from 'agent-logs'
import type { Source } from 'agent-logs'
import { useEffect, useState } from 'react'

import type { Reply, SourcesView } from './reader/api'
import type { StartedReader } from './reader/start-reader'

const mb = (bytes: number): string => `${(bytes / 1_000_000).toFixed(1)} MB`
const day = (ms: number | null): string => (ms === null ? '-' : new Date(ms).toISOString().slice(0, 10))
const time = (ms: number | null): string => (ms === null ? 'never' : new Date(ms).toISOString().slice(11, 19))

function Row({ source }: { readonly source: Source }) {
  return (
    <tr data-testid="source-row" data-source-id={source.id} data-status={source.status}>
      <td className="pr-3">{source.label}</td>
      <td className="pr-3">{source.runner}</td>
      <td className="pr-3 text-right">{source.fileCount}</td>
      <td className="pr-3 text-right">{mb(source.totalBytes)}</td>
      <td className="pr-3">
        {day(source.minStartedAt)} to {day(source.maxEndedAt)}
      </td>
      <td className="pr-3">{time(source.lastScannedAt)}</td>
      <td className="pr-3">{source.status}</td>
      <td className="text-[var(--rx-fg-dim)]">{source.id}</td>
    </tr>
  )
}

const BUTTON = 'rounded-[var(--rx-radius-md)] border border-[var(--rx-border)] px-2 py-0.5 text-[var(--rx-fg)]'
const FIELD = 'rounded-[var(--rx-radius-md)] border border-[var(--rx-border)] bg-transparent px-1 text-[var(--rx-fg)]'

export function SourcesReadout({ reader }: { readonly reader: StartedReader | null }) {
  const [view, setView] = useState<SourcesView | null>(null)
  const [path, setPath] = useState('')
  const [label, setLabel] = useState('')
  const [id, setId] = useState('')
  const [said, setSaid] = useState('')

  useEffect(() => {
    if (reader === null) return
    let live = true
    const fetchView = (): void => {
      void reader.client.getSourcesView({}).then((reply) => {
        if (!reply.ok) return
        performance.mark('runs:sources-view', { detail: reply.value })
        if (live) setView(reply.value)
      })
    }
    const stop = reader.client.subscribe((event) => {
      if (event.kind === 'sources-changed' || event.kind === 'scan-started' || event.kind === 'scan-finished') fetchView()
    })
    fetchView()
    return () => {
      live = false
      stop()
    }
  }, [reader])

  if (reader === null) return null

  const report = <T,>(call: string, reply: Reply<T>): void => {
    performance.mark('runs:sources-reply', { detail: { call, reply: reply.ok ? { ok: true, value: reply.value } : reply } })
    setSaid(reply.ok ? `${call}: done` : `${call}: ${reply.error.kind}`)
  }
  const add = (): void => {
    const root = path.trim()
    if (!isAbsolutePath(root)) {
      setSaid('addSource: the path is not absolute')
      return
    }
    void reader.client.addSource({ rootPath: absPath(root), label: label === '' ? null : label }).then((r) => {
      report('addSource', r)
    })
  }
  const idOrNull = (): ReturnType<typeof sourceId> | null => {
    if (id.trim() === '') {
      setSaid('type a source id first')
      return null
    }
    return sourceId(id.trim())
  }
  const relabel = (): void => {
    const sid = idOrNull()
    if (sid === null) return
    void reader.client.relabelSource({ sourceId: sid, label }).then((r) => {
      report('relabelSource', r)
    })
  }
  const remove = (): void => {
    const sid = idOrNull()
    if (sid === null) return
    void reader.client.removeSource({ sourceId: sid, deleteStoredCopy: false }).then((r) => {
      report('removeSource', r)
    })
  }

  return (
    <div className="mt-3 space-y-1" data-testid="sources-readout" data-label-count={view?.sourceLabelCount ?? ''}>
      <div data-testid="sources-summary">
        {view === null ? 'no sources yet' : `${String(view.sources.length)} sources, ${String(view.sourceLabelCount)} labels`}
      </div>
      {view !== null && view.sources.length > 0 ? (
        <table className="text-left">
          <thead>
            <tr className="text-[var(--rx-fg-dim)]">
              <th className="pr-3 font-normal">label</th>
              <th className="pr-3 font-normal">runner</th>
              <th className="pr-3 font-normal">files</th>
              <th className="pr-3 font-normal">size</th>
              <th className="pr-3 font-normal">dates</th>
              <th className="pr-3 font-normal">last scan</th>
              <th className="pr-3 font-normal">status</th>
              <th className="font-normal">id</th>
            </tr>
          </thead>
          <tbody>
            {view.sources.map((s) => (
              <Row key={s.id} source={s} />
            ))}
          </tbody>
        </table>
      ) : null}
      <div className="flex flex-wrap gap-2 pt-1">
        <input data-testid="sources-path" className={FIELD} placeholder="folder" value={path} onChange={(e) => { setPath(e.target.value) }} />
        <input data-testid="sources-label" className={FIELD} placeholder="label" value={label} onChange={(e) => { setLabel(e.target.value) }} />
        <input data-testid="sources-id" className={FIELD} placeholder="source id" value={id} onChange={(e) => { setId(e.target.value) }} />
        <button type="button" data-testid="sources-add" className={BUTTON} onClick={add}>
          Add folder
        </button>
        <button type="button" data-testid="sources-relabel" className={BUTTON} onClick={relabel}>
          Relabel
        </button>
        <button type="button" data-testid="sources-remove" className={BUTTON} onClick={remove}>
          Remove
        </button>
      </div>
      {said !== '' ? <div data-testid="sources-said">{said}</div> : null}
    </div>
  )
}
