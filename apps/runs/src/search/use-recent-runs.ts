// The empty palette's recent runs, for the range, filters and hidden sources now in force.
//
// On the Index they come from the reply the screen already shows, so opening the palette there
// asks nothing. That reply counts only while it answers the scope in force. Without one (any other
// screen, or an Index still waiting for its reply) an open palette asks `getIndexView` itself, and
// again on `index-changed`. Until a reply for this scope lands it lists nothing: never the runs of
// an earlier filter.

import { instant } from 'agent-logs'
import { useEffect, useMemo, useRef, useState } from 'react'

import type { ApiError, IndexView, ReaderClient, SearchRow } from '../reader/api'
import { recentRuns } from './palette-items'
import type { SearchScope } from './use-search'

/** An Index reply and the scope it was asked with. */
export interface ScopedView {
  readonly view: IndexView
  readonly scope: SearchScope
}

export interface RecentRuns {
  readonly rows: readonly SearchRow[]
  readonly loading: boolean
  readonly error: ApiError | null
}

/** The scope by value: a new array holding the same filters is the same scope. */
const keyOf = ({ range, filters, hiddenSourceLabels }: SearchScope): string => JSON.stringify([range, filters, hiddenSourceLabels])

interface Answer {
  readonly client: ReaderClient
  readonly key: string
  readonly rows: readonly SearchRow[]
  readonly error: ApiError | null
}

const NO_ROWS: readonly SearchRow[] = []

export function useRecentRuns(client: ReaderClient | null, open: boolean, scope: SearchScope, timeZone: string, held: ScopedView | null): RecentRuns {
  const [answer, setAnswer] = useState<Answer | null>(null)
  const scopeRef = useRef(scope)
  useEffect(() => {
    scopeRef.current = scope
  })
  const key = keyOf(scope)
  const heldRows = useMemo(() => (held !== null && keyOf(held.scope) === key ? recentRuns(held.view) : null), [held, key])
  const asking = open && client !== null && heldRows === null

  useEffect(() => {
    if (!asking) return
    let pending: AbortController | undefined
    const ask = (): void => {
      pending?.abort()
      pending = new AbortController()
      const { signal } = pending
      const { range, filters, hiddenSourceLabels } = scopeRef.current
      void client.getIndexView({ range, brush: null, asOf: instant(Date.now()), timeZone, filters, hiddenSourceLabels }, { signal }).then((reply) => {
        if (signal.aborted) return
        setAnswer({ client, key, rows: reply.ok ? recentRuns(reply.value) : NO_ROWS, error: reply.ok ? null : reply.error })
      })
    }
    ask()
    const stop = client.subscribe((event) => {
      if (event.kind === 'index-changed') ask()
    })
    return () => {
      pending?.abort()
      stop()
      // The next opening asks afresh: the index may have changed while the palette was closed.
      setAnswer(null)
    }
  }, [asking, client, key, timeZone])

  if (heldRows !== null) return { rows: heldRows, loading: false, error: null }
  if (!asking) return { rows: NO_ROWS, loading: false, error: null }
  if (answer?.client !== client || answer.key !== key) return { rows: NO_ROWS, loading: true, error: null }
  return { rows: answer.rows, loading: false, error: answer.error }
}
