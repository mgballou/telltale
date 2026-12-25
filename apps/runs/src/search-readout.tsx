// A plain readout of `search` on `#/readouts`, for `app-check search-api`, until the
// ⌘K palette sends it. It sends the typed query `times` times and marks each reply as
// `runs:search-reply` with the reader's own time, the page's time, the reply's size as JSON and
// the length of each list, never the matches. "Replace" sends the query and, before it can
// answer, a second one that aborts it, as the next keystroke does.

import { instant } from 'agent-logs'
import { useState } from 'react'

import type { Reply, SearchRequest, SearchResult, TimeRangeKey } from './reader/api'
import type { StartedReader } from './reader/start-reader'

const BUTTON = 'rounded-[var(--rx-radius-md)] border border-[var(--rx-border)] px-2 py-0.5 text-[var(--rx-fg)]'
const FIELD = 'rounded-[var(--rx-radius-md)] border border-[var(--rx-border)] bg-transparent px-1 text-[var(--rx-fg)]'
const RANGES: readonly TimeRangeKey[] = ['24h', '7d', '30d', 'all']

function lengthsOf(r: SearchResult, query: string) {
  const folded = query.trim().toLowerCase()
  return {
    runs: r.runs.length,
    matched: r.matchedRunIds.length,
    byDaySum: r.matchedByDay.reduce((n, d) => n + d.count, 0),
    days: r.matchedByDay.length,
    files: r.files.length,
    tools: r.tools.length,
    suggestions: r.filterSuggestions.length,
    titleHit: r.runs.some((run) => run.title.toLowerCase().includes(folded)),
    fileHit: r.files.some((file) => file.path.toLowerCase().includes(folded)),
  }
}

export function SearchReadout({ reader }: { readonly reader: StartedReader | null }) {
  const [query, setQuery] = useState('')
  const [range, setRange] = useState('all')
  const [limit, setLimit] = useState('5')
  const [times, setTimes] = useState('1')
  const [said, setSaid] = useState('')

  if (reader === null) return null

  const requestOf = (i: number): SearchRequest | null => {
    const key = RANGES.find((r) => r === range.trim())
    if (key === undefined) {
      setSaid(`range must be one of ${RANGES.join(', ')}`)
      return null
    }
    return {
      query,
      range: key,
      limit: Number(limit),
      asOf: instant(Date.now() + i),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      hiddenSourceLabels: [],
      filters: [],
    }
  }

  const mark = (i: number, wallMs: number, reply: Reply<SearchResult>, kind: string): void => {
    const detail = reply.ok
      ? { kind, i, ok: true, elapsed: reply.meta.elapsed, wallMs, bytes: JSON.stringify(reply.value).length, limit: Number(limit), ...lengthsOf(reply.value, query) }
      : { kind, i, ok: false, error: reply.error, wallMs }
    performance.mark('runs:search-reply', { detail })
    setSaid(reply.ok ? `search: ${String(reply.value.matchedRunIds.length)} matches` : `search: ${reply.error.kind}`)
  }

  const run = async (): Promise<void> => {
    const count = Math.max(1, Math.min(100, Number(times) || 1))
    for (let i = 0; i < count; i += 1) {
      const request = requestOf(i)
      if (request === null) return
      const t0 = performance.now()
      const reply = await reader.client.search(request)
      mark(i, performance.now() - t0, reply, 'timed')
    }
  }

  const replace = async (): Promise<void> => {
    const first = requestOf(0)
    const second = requestOf(1)
    if (first === null || second === null) return
    const controller = new AbortController()
    const t0 = performance.now()
    const replaced = reader.client.search(first, { signal: controller.signal })
    controller.abort()
    const next = reader.client.search(second)
    mark(0, performance.now() - t0, await replaced, 'replaced')
    mark(1, performance.now() - t0, await next, 'replacement')
  }

  return (
    <div className="mt-3 space-y-1" data-testid="search-readout">
      <div className="flex flex-wrap gap-2 pt-1">
        <input data-testid="search-query" className={FIELD} placeholder="query" value={query} onChange={(e) => { setQuery(e.target.value) }} />
        <input data-testid="search-range" className={FIELD} placeholder="range" value={range} onChange={(e) => { setRange(e.target.value) }} />
        <input data-testid="search-limit" className={FIELD} placeholder="limit" value={limit} onChange={(e) => { setLimit(e.target.value) }} />
        <input data-testid="search-times" className={FIELD} placeholder="times" value={times} onChange={(e) => { setTimes(e.target.value) }} />
        <button type="button" data-testid="search-run" className={BUTTON} onClick={() => { void run() }}>
          search
        </button>
        <button type="button" data-testid="search-replace" className={BUTTON} onClick={() => { void replace() }}>
          Replace
        </button>
      </div>
      {said !== '' ? <div data-testid="search-said">{said}</div> : null}
    </div>
  )
}
