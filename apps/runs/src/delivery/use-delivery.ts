// `getDeliveryView` for the goal one run belongs to, with what the person recorded about it.
// The first ask finds the goal's pull requests and commits; when records are kept for those, a
// second ask includes them. It asks again when the index or the records change.

import { instant, runId as runIdOf } from 'agent-logs'
import type { RunId } from 'agent-logs'
import { useEffect, useState } from 'react'

import type { ApiError, ReaderClient } from '../reader/api'
import type { DeliveryView, GoalLink, GoalRecord } from '../reader/delivery-types'
import { linksNaming, recordsFor } from './goal-store'
import type { Saved } from './goal-store'

export type DeliveryState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'view'; readonly view: DeliveryView }
  | { readonly kind: 'error'; readonly text: string }

const LOADING: DeliveryState = { kind: 'loading' }

function errorText(error: ApiError): string {
  if (error.kind === 'not-found') return 'Run not found. It may not be indexed yet; the page asks again when the index changes.'
  if (error.kind === 'invalid-request') return `The reader refused this goal: ${error.why}`
  return `Could not answer for this run (${error.kind}).`
}

async function askFor(client: ReaderClient, runId: RunId, saved: Saved, signal: AbortSignal): Promise<DeliveryState> {
  const ask = (links: readonly GoalLink[], records: readonly GoalRecord[]) =>
    client.getDeliveryView({ goal: { asked: null, links, records }, asOf: instant(Date.now()) }, { signal })

  let links: readonly GoalLink[] = [{ kind: 'run', runId }, ...saved.links.filter((l) => l.openedFrom === runId).map((l) => l.link)]
  let reply = await ask(links, [])
  if (!reply.ok) return { kind: 'error', text: errorText(reply.error) }
  const { pullRequests, commits, gaps } = reply.value
  const named = pullRequests.length + commits.length + gaps.length === 0 ? linksNaming(saved, runId) : []
  if (named.length > 0) {
    links = [...links, ...named]
    reply = await ask(links, [])
    if (!reply.ok) return { kind: 'error', text: errorText(reply.error) }
  }
  const records = recordsFor(saved, runId, reply.value)
  if (records.length > 0) reply = await ask(links, records.map((r) => r.record))
  return reply.ok ? { kind: 'view', view: reply.value } : { kind: 'error', text: errorText(reply.error) }
}

export function useDelivery(client: ReaderClient | null, runId: string, saved: Saved): DeliveryState {
  // Held with its run, so a new run reads Loading and never the last one's answer.
  const [held, setHeld] = useState<{ readonly runId: string; readonly state: DeliveryState }>({ runId, state: LOADING })

  useEffect(() => {
    const put = (state: DeliveryState): void => {
      setHeld({ runId, state })
    }
    if (client === null) {
      put({ kind: 'error', text: 'Open the desktop app to read runs.' })
      return
    }
    let id: RunId
    try {
      id = runIdOf(runId)
    } catch {
      put({ kind: 'error', text: 'Not a run id.' })
      return
    }
    let pending: AbortController | undefined
    const refresh = (): void => {
      pending?.abort()
      const controller = new AbortController()
      pending = controller
      void askFor(client, id, saved, controller.signal).then((state) => {
        if (!controller.signal.aborted) put(state)
      })
    }
    refresh()
    const stop = client.subscribe((event) => {
      if (event.kind === 'index-changed') refresh()
    })
    return () => {
      pending?.abort()
      stop()
    }
  }, [client, runId, saved])

  return held.runId === runId ? held.state : LOADING
}
