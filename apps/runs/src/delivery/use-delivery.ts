// `getDeliveryView` for the goal a page is opened on, with what the person recorded about it.
// `resolve-goal.ts` joins the two. Asks again when the index or the storage changes.

import { instant, runId as runIdOf } from 'agent-logs'
import { useEffect, useState } from 'react'

import type { ApiError, ReaderClient } from '../reader/api'
import type { Saved } from './goal-store'
import { resolveGoal } from './resolve-goal'
import type { Opener, Resolved } from './resolve-goal'

export type DeliveryState =
  | { readonly kind: 'loading' }
  | ({ readonly kind: 'view' } & Resolved)
  | { readonly kind: 'error'; readonly text: string }

const LOADING: DeliveryState = { kind: 'loading' }

function errorText(error: ApiError): string {
  if (error.kind === 'not-found') return 'Run not found. It may not be indexed yet; the page asks again when the index changes.'
  if (error.kind === 'invalid-request') return `The reader refused this goal: ${error.why}`
  return `Could not answer for this run (${error.kind}).`
}

async function askFor(client: ReaderClient, opener: Opener, saved: Saved, signal: AbortSignal): Promise<DeliveryState> {
  const goal = await resolveGoal(
    (links, answers = []) => client.getDeliveryView({ goal: { asked: null, links, records: answers.map((a) => a.record) }, asOf: instant(Date.now()) }, { signal }),
    opener,
    saved,
  )
  return goal.ok ? { kind: 'view', ...goal.value } : { kind: 'error', text: errorText(goal.error) }
}

/** `pullRequest` names the goal when the run alone does not. */
export function useDelivery(client: ReaderClient | null, runId: string, pullRequest: string | null, saved: Saved): DeliveryState {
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
    let opener: Opener
    try {
      opener = pullRequest === null ? { kind: 'run', runId: runIdOf(runId) } : { kind: 'pull-request', address: pullRequest }
    } catch {
      put({ kind: 'error', text: 'Not a run id.' })
      return
    }
    let pending: AbortController | undefined
    const refresh = (): void => {
      pending?.abort()
      const controller = new AbortController()
      pending = controller
      void askFor(client, opener, saved, controller.signal).then((state) => {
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
  }, [client, runId, pullRequest, saved])

  return held.runId === runId ? held.state : LOADING
}
