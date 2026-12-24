// `search` for the palette's query: sent 80 ms after the last keystroke, and aborted when a newer
// keystroke, scope or index replaces it. An empty query, or a closed palette, asks nothing.
//
// Each call and reply sets a mark (`runs:palette-call`, `runs:palette-reply`) with counts only, so
// a check can count the calls sent and aborted and time the replies without a test hook.

import { instant } from 'agent-logs'
import { useEffect, useRef, useState } from 'react'

import type { ApiError, IndexFilter, ReaderClient, SearchResult, TimeRangeKey } from '../reader/api'

export const SEARCH_DEBOUNCE_MS = 80
/** Rows under RUNS. */
export const PALETTE_LIMIT = 5

export interface SearchScope {
  readonly range: TimeRangeKey
  readonly filters: readonly IndexFilter[]
  readonly hiddenSourceLabels: readonly string[]
}

export interface SearchState {
  /** The newest reply. It stays while a newer query is on its way, so the list does not blink. */
  readonly result: SearchResult | null
  /** The call that `result` answers, counted from 1. */
  readonly seq: number
  /** A call is waiting out the debounce or on its way. */
  readonly loading: boolean
  readonly error: ApiError | null
}

const IDLE: SearchState = { result: null, seq: 0, loading: false, error: null }

/** What a held result or error belongs to: the client, the trimmed query, the scope and the index version. */
interface SearchKey {
  readonly client: ReaderClient
  readonly query: string
  readonly range: TimeRangeKey
  readonly filtersKey: string
  readonly hiddenKey: string
  readonly timeZone: string
  readonly indexVersion: number
}

const sameKey = (a: SearchKey | null, b: SearchKey): boolean =>
  a !== null &&
  a.client === b.client &&
  a.query === b.query &&
  a.range === b.range &&
  a.filtersKey === b.filtersKey &&
  a.hiddenKey === b.hiddenKey &&
  a.timeZone === b.timeZone &&
  a.indexVersion === b.indexVersion

/** The state, and the query, scope and index its result or error answers. */
interface Held extends SearchState {
  readonly answered: SearchKey | null
}

const IDLE_HELD: Held = { ...IDLE, answered: null }

export function useSearch(client: ReaderClient | null, open: boolean, query: string, scope: SearchScope, timeZone: string): SearchState {
  const [state, setState] = useState<Held>(IDLE_HELD)
  // Bumped by `index-changed`, so matches follow a scan that lands while the palette is open.
  const [indexVersion, setIndexVersion] = useState(0)
  const calls = useRef(0)
  // The effect below reads the scope from here; its keys decide when it runs again.
  const scopeRef = useRef(scope)
  useEffect(() => {
    scopeRef.current = scope
  })
  const q = query.trim()
  const active = open && client !== null && q !== ''
  const { range } = scope
  // The filters and labels by value: a new array with the same filters asks nothing new.
  const filtersKey = JSON.stringify(scope.filters)
  const hiddenKey = JSON.stringify(scope.hiddenSourceLabels)
  const currentKey: SearchKey | null = active ? { client, query: q, range, filtersKey, hiddenKey, timeZone, indexVersion } : null

  useEffect(() => {
    if (!active) return
    return client.subscribe((event) => {
      if (event.kind === 'index-changed') setIndexVersion((v) => v + 1)
    })
  }, [active, client])

  useEffect(() => {
    if (!active) {
      // The next query starts from nothing, not from the matches of the last one.
      setState(IDLE_HELD)
      return
    }
    const answered: SearchKey = { client, query: q, range, filtersKey, hiddenKey, timeZone, indexVersion }
    // Searching now: an error from the last call no longer stands.
    setState((s) => (s.loading && s.error === null ? s : { ...s, loading: true, error: null }))
    const { filters, hiddenSourceLabels } = scopeRef.current
    const controller = new AbortController()
    const timer = setTimeout(() => {
      calls.current += 1
      const seq = calls.current
      const t0 = performance.now()
      performance.mark('runs:palette-call', { detail: { seq, queryLength: q.length } })
      const request = { query: q, range, asOf: instant(Date.now()), timeZone, hiddenSourceLabels, filters, limit: PALETTE_LIMIT }
      void client.search(request, { signal: controller.signal }).then((reply) => {
        const wallMs = performance.now() - t0
        if (!reply.ok) {
          performance.mark('runs:palette-reply', { detail: { seq, ok: false, error: reply.error.kind, wallMs } })
          // A newer key, scope or index replaced this call: its reply, however late, shows nothing.
          if (reply.error.kind === 'cancelled' || controller.signal.aborted) return
          // The list belonged to the query before; the error stands alone.
          setState({ result: null, seq, loading: false, error: reply.error, answered })
          return
        }
        const r = reply.value
        performance.mark('runs:palette-reply', {
          detail: {
            seq,
            ok: true,
            wallMs,
            readerMs: reply.meta.elapsed,
            runs: r.runs.length,
            matched: r.matchedRunIds.length,
            days: r.matchedByDay.length,
            files: r.files.length,
            tools: r.tools.length,
            suggestions: r.filterSuggestions.length,
          },
        })
        if (controller.signal.aborted) return
        setState({ result: r, seq, loading: false, error: null, answered })
      })
    }, SEARCH_DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [active, client, q, range, filtersKey, hiddenKey, timeZone, indexVersion])

  // A closed palette or an empty query shows no matches, whatever the last reply was. A reply to
  // another query, scope or index reads as loading from the very first render, before the effect
  // runs, so Enter never opens a row the field no longer asks for.
  if (currentKey === null) return IDLE
  const { answered, ...shown } = state
  return sameKey(answered, currentKey) ? shown : { ...shown, loading: true, error: null }
}
