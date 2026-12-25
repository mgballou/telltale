// `getDeliveryView` for the goal one run belongs to, with what the person recorded about it.
// Resolve log and manual links before selecting records. Refresh when the index or storage changes.

import { instant, runId as runIdOf } from 'agent-logs'
import type { RunId } from 'agent-logs'
import { useEffect, useState } from 'react'

import type { ApiError, ReaderClient } from '../reader/api'
import type { DeliveryView, GoalLink, GoalRecord } from '../reader/delivery-types'
import { hasLink, isKeyed, keysAsLinks, linksNaming, misplacedIn, openersNaming, recordsFor } from './goal-store'
import type { Saved, SavedLink, SavedRecord } from './goal-store'

export type DeliveryState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'view'; readonly view: DeliveryView; readonly links: readonly SavedLink[]; readonly records: readonly SavedRecord[]; readonly uncounted: ReadonlySet<SavedRecord> }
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

  const active = new Set(saved.links.filter((link) => link.openedFrom === runId))
  const links: GoalLink[] = [{ kind: 'run', runId }, ...[...active].map(({ link }) => link)]
  let reply = await ask(links, [])
  if (!reply.ok) return { kind: 'error', text: errorText(reply.error) }
  if (!isKeyed(reply.value) && reply.value.gaps.length === 0) {
    let named = linksNaming(saved, runId)
    const openers = named.length > 0 ? openersNaming(saved, runId) : []
    if (openers.length > 0) {
      // Keep only what the goal still has where the record was made: a link can be gone since.
      const live: DeliveryView[] = []
      for (const opener of openers) {
        const source = await ask([{ kind: 'run', runId: runIdOf(opener) }, ...saved.links.filter((l) => l.openedFrom === opener).map((l) => l.link)], [])
        if (source.ok) live.push(source.value)
        else if (source.error.kind !== 'not-found') return { kind: 'error', text: errorText(source.error) }
      }
      named = named.filter((link) => live.some((view) => hasLink(view, link)))
    }
    if (named.length > 0) {
      links.push(...named)
      reply = await ask(links, [])
      if (!reply.ok) return { kind: 'error', text: errorText(reply.error) }
    }
  }

  // Follow manual links in both directions, expanding through the reader after each pass.
  // A run that only mentioned the goal or also belongs to another PR cannot lend it links.
  const followed = new Set<string>([runId])
  for (;;) {
    const view = reply.value
    const participants = new Set<string>(view.runs
      .filter((run) => !run.servesOtherGoals && run.roles.some((role) => role !== 'mention'))
      .map((run) => run.runId))
    const origins = new Set(saved.links
      .filter(({ openedFrom, link }) => !followed.has(openedFrom) && (participants.has(openedFrom) || hasLink(view, link)))
      .map(({ openedFrom }) => openedFrom))
    if (origins.size === 0) break
    let grew = false
    for (const origin of origins) {
      followed.add(origin)
      const group = saved.links.filter(({ openedFrom }) => openedFrom === origin)
      const targets = group.map(({ link }) => link)
      const source = await ask([{ kind: 'run', runId: runIdOf(origin) }, ...targets], [])
      // A stored link can outlive its source log.
      if (!source.ok && source.error.kind === 'not-found') continue
      if (!source.ok) return { kind: 'error', text: errorText(source.error) }
      for (const link of group) active.add(link)
      links.push(...targets, ...keysAsLinks(source.value))
      grew = true
    }
    if (!grew) break
    reply = await ask(links, [])
    if (!reply.ok) return { kind: 'error', text: errorText(reply.error) }
  }

  const records = recordsFor(saved, runId, reply.value)
  const uncounted = new Set<SavedRecord>()
  while (records.length > 0) {
    const counted = records.filter((r) => !uncounted.has(r))
    reply = await ask(links, counted.map((r) => r.record))
    if (!reply.ok) return { kind: 'error', text: errorText(reply.error) }
    const misplaced = misplacedIn(reply.value, counted)
    if (misplaced === null) break
    uncounted.add(misplaced)
  }
  return { kind: 'view', view: reply.value, links: [...active], records, uncounted }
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
