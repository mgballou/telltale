// What a person recorded about a goal by hand: a link the logs lack, a use, a review's answer.
// No log says "I used it and it worked", so without these no goal could ever read as shipped.
//
// The reader keeps no goals. The records stay in the app's own web storage, on this machine.
// A record is kept with the pull requests and commits its goal had, so it is found again from
// any run of that goal. A link joins the run it was added from to a pull request or commit.

import { instant, sameCommit } from 'agent-logs'
import type { RunId } from 'agent-logs'

import type { DeliveryView, GoalLink, GoalRecord } from '../reader/delivery-types'
import { checkDeliveryViewRequest } from '../reader/delivery-view'
import { isObject } from '../reader/wire'

/** What ties a goal's runs together, as `getDeliveryView` found it. */
export type GoalKeys = Pick<DeliveryView, 'pullRequests' | 'commits'>

export interface SavedLink {
  readonly openedFrom: string
  readonly link: GoalLink
}

export interface SavedRecord extends GoalKeys {
  readonly openedFrom: string
  readonly record: GoalRecord
}

export interface Saved {
  readonly links: readonly SavedLink[]
  readonly records: readonly SavedRecord[]
}

export const STORE_KEY = 'telltale:goals'
export const NOTHING_SAVED: Saved = { links: [], records: [] }

const textsIn = (value: unknown): readonly string[] => (Array.isArray(value) ? value.filter((v) => typeof v === 'string') : [])

/** The reader's own check, on one link and one record at a time, so one bad entry drops alone. */
function goalOf(links: readonly unknown[], records: readonly unknown[]) {
  const checked = checkDeliveryViewRequest({ goal: { asked: null, links, records }, asOf: instant(0) })
  return checked.ok ? checked.value.goal : { links: [], records: [] }
}

export function readSaved(text: string | null): Saved {
  let raw: unknown
  try {
    raw = JSON.parse(text ?? 'null')
  } catch {
    return NOTHING_SAVED
  }
  if (!isObject(raw)) return NOTHING_SAVED
  const items = (value: unknown) => (Array.isArray(value) ? value.filter(isObject) : [])
  return {
    links: items(raw['links']).flatMap(({ openedFrom, link }) => {
      const [source, target] = goalOf([{ kind: 'run', runId: openedFrom }, link], []).links
      return source?.kind === 'run' && target !== undefined ? [{ openedFrom: source.runId, link: target }] : []
    }),
    records: items(raw['records']).flatMap(({ openedFrom, record, pullRequests, commits }) =>
      typeof openedFrom === 'string'
        ? goalOf([], [record]).records.map((r) => ({ openedFrom, record: r, pullRequests: textsIn(pullRequests), commits: textsIn(commits) }))
        : []),
  }
}

export function loadSaved(): Saved {
  try {
    return readSaved(window.localStorage.getItem(STORE_KEY))
  } catch {
    return NOTHING_SAVED
  }
}

/** False when the window refused to store it. */
export function storeSaved(saved: Saved): boolean {
  try {
    window.localStorage.setItem(STORE_KEY, JSON.stringify(saved))
    return true
  } catch {
    return false
  }
}

export const isKeyed = (keys: GoalKeys): boolean => keys.pullRequests.length > 0 || keys.commits.length > 0

const sameGoal = (a: GoalKeys, b: GoalKeys): boolean =>
  a.pullRequests.some((p) => b.pullRequests.includes(p)) || a.commits.some((c) => b.commits.some((d) => sameCommit(c, d)))

export function hasLink(keys: GoalKeys, link: GoalLink): boolean {
  if (link.kind === 'pull-request') return keys.pullRequests.includes(link.address)
  return link.kind === 'commit' && keys.commits.some((commit) => sameCommit(commit, link.commit))
}

export function keysAsLinks(keys: GoalKeys): readonly GoalLink[] {
  return [
    ...keys.pullRequests.map((address): GoalLink => ({ kind: 'pull-request', address })),
    ...keys.commits.map((commit): GoalLink => ({ kind: 'commit', commit })),
  ]
}

export const isLocalRecord = (record: SavedRecord, runId: string): boolean =>
  record.openedFrom === runId && !isKeyed(record)

/** An unkeyed use or review needs the unkeyed attempt it was recorded against. */
export function recordsFor(saved: Saved, openedFrom: string, keys: GoalKeys): readonly SavedRecord[] {
  if (isKeyed(keys)) {
    return saved.records.filter((savedRecord) => {
      const { record } = savedRecord
      return sameGoal(savedRecord, keys) && (
        record.kind !== 'use' || record.commit === null || hasLink(keys, { kind: 'commit', commit: record.commit })
      )
    })
  }
  const local = saved.records.filter((record) => isLocalRecord(record, openedFrom))
  return local.some(({ record }) => record.kind === 'attempt') ? local : []
}

/**
 * Links for a run whose own log ties it to nothing, but which a record names: the run that
 * tried the result. Records of two goals name no single one, so they give no link.
 */
export function linksNaming(saved: Saved, runId: RunId): readonly GoalLink[] {
  const naming = saved.records.filter((r) => r.record.runId === runId && isKeyed(r))
  const [first] = naming
  if (first === undefined || !naming.every((r) => sameGoal(first, r))) return []
  // Seed a named use with the result it tried. The reader and live manual links can
  // find the rest of the goal without restoring a link that has since been removed.
  const commit = first.record.kind === 'use' ? first.record.commit : null
  return commit === null ? keysAsLinks(first) : [{ kind: 'commit', commit }]
}
