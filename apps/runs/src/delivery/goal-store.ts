// What a person recorded about a goal by hand: a link the logs lack, a use, a review's answer.
// No log says "I used it and it worked", so without these no goal could ever read as shipped.
//
// The reader keeps no goals. The records stay in the app's own web storage, on this machine.
// A record is kept with the pull requests and commits its goal had, so it is found again from
// any run of that goal. A link joins the run it was added from to a pull request or commit.
// A use or a review also names the attempt it answers. The reader places both by time alone, so
// a link added or removed later could otherwise hand the answer to another attempt.

import { commitId, instant, sameCommit } from 'agent-logs'
import type { Instant, RunId } from 'agent-logs'

import type { DeliveryAttempt, DeliveryView, GoalLink, GoalRecord } from '../reader/delivery-types'
import { checkDeliveryViewRequest } from '../reader/delivery-view'
import { isTime } from '../reader/index-view'
import { isObject } from '../reader/wire'

/** What ties a goal's runs together, as `getDeliveryView` found it. */
export type GoalKeys = Pick<DeliveryView, 'pullRequests' | 'commits'>

export interface SavedLink {
  readonly openedFrom: string
  readonly link: GoalLink
}

/** Which attempt a use or a review answers: its commit, or its run and time when no log shows one. */
export interface AttemptRef {
  readonly commit: string | null
  readonly runId: string | null
  readonly at: Instant
}

export interface SavedRecord extends GoalKeys {
  readonly openedFrom: string
  readonly record: GoalRecord
  readonly answers: AttemptRef | null             // null only for an attempt
}

export interface Saved {
  readonly links: readonly SavedLink[]
  readonly records: readonly SavedRecord[]
}

export const STORE_KEY = 'telltale:goals'
export const NOTHING_SAVED: Saved = { links: [], records: [] }

const textsIn = (value: unknown): readonly string[] => (Array.isArray(value) ? value.filter((v) => typeof v === 'string') : [])

function refIn(value: unknown): AttemptRef | null {
  if (!isObject(value)) return null
  const { commit, runId, at } = value
  const known = typeof commit === 'string' ? commitId(commit) : null
  if ((known === null && commit !== null) || (runId !== null && typeof runId !== 'string') || !isTime(at)) return null
  return { commit: known, runId, at: instant(at) }
}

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
    records: items(raw['records']).flatMap(({ openedFrom, record, answers, pullRequests, commits }) => {
      const [checked] = goalOf([], [record]).records
      const ref = refIn(answers)
      if (typeof openedFrom !== 'string' || checked === undefined || (ref === null && checked.kind !== 'attempt')) return []
      return [{ openedFrom, record: checked, answers: ref, pullRequests: textsIn(pullRequests), commits: textsIn(commits) }]
    }),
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

export const refOf = ({ commit, runIds, at }: DeliveryAttempt): AttemptRef => ({ commit, runId: runIds[0] ?? null, at })

/** Without a commit on both sides, only the same run at the same time is the same result. */
function isAttempt(attempt: DeliveryAttempt, ref: AttemptRef): boolean {
  const { commit, runId, at } = refOf(attempt)
  if (commit !== null && ref.commit !== null) return sameCommit(commit, ref.commit)
  return commit === ref.commit && runId === ref.runId && at === ref.at
}

/** True for a use or a review of the attempt this record stands for, which goes when it goes. */
export const answersRecorded = (answer: SavedRecord, attempt: SavedRecord): boolean =>
  attempt.record.kind === 'attempt' && answer.answers?.commit === null && answer.answers.runId === attempt.record.runId &&
  (isKeyed(attempt) ? sameGoal(answer, attempt) : isLocalRecord(answer, attempt.openedFrom))

/**
 * The earliest record that `view`, asked with these records, gives to another attempt than the
 * one it answers. One at a time, since a record in the wrong place also moves those after it.
 */
export function misplacedIn(view: DeliveryView, records: readonly SavedRecord[]): SavedRecord | null {
  let first: { readonly saved: SavedRecord; readonly at: number } | null = null
  for (const saved of records) {
    const { record, answers } = saved
    // The reader itself checks a use that names its commit.
    if (record.kind === 'attempt' || answers === null || (record.kind === 'use' && record.commit !== null)) continue
    const found = view.runs.find((run) => run.runId === record.runId)?.found
    const at = record.at ?? (found?.kind === 'indexed' ? (record.kind === 'use' ? found.startedAt : found.endedAt) : null)
    const holder = view.attempts.find((attempt) => record.kind === 'use'
      ? attempt.uses.some((u) => u.runId === record.runId && u.at === at && u.result === record.result && u.commit === null)
      : attempt.reviews.some((r) => r.runId === record.runId && r.at === at && r.answer === record.answer))
    // One the reader could not place leaves its gap, unless its attempt is not here at all.
    if (holder === undefined ? view.attempts.some((a) => isAttempt(a, answers)) : isAttempt(holder, answers)) continue
    const time = holder === undefined || at === null ? Infinity : at
    if (first === null || time < first.at) first = { saved, at: time }
  }
  return first?.saved ?? null
}

/** An unkeyed use or review needs the unkeyed attempt it was recorded against. */
export function recordsFor(saved: Saved, openedFrom: string, keys: GoalKeys): readonly SavedRecord[] {
  if (isKeyed(keys)) {
    return saved.records.filter((savedRecord) => {
      if (!sameGoal(savedRecord, keys)) return false
      // "This run did the work" was said of every link the goal had then.
      if (savedRecord.record.kind === 'attempt') return keysAsLinks(savedRecord).every((link) => hasLink(keys, link))
      const commit = savedRecord.answers?.commit ?? null
      return commit === null || hasLink(keys, { kind: 'commit', commit })
    })
  }
  const local = saved.records.filter((record) => isLocalRecord(record, openedFrom))
  return local.some(({ record }) => record.kind === 'attempt') ? local : []
}

/** The runs a goal was opened from when a record named this run without a commit to go by. */
export function openersNaming(saved: Saved, runId: RunId): readonly string[] {
  const naming = saved.records.filter((r) => r.record.runId === runId && isKeyed(r))
  return (naming[0]?.answers?.commit ?? null) === null ? [...new Set(naming.map((r) => r.openedFrom))] : []
}

/**
 * Links for a run whose own log ties it to nothing, but which a record names: the run that
 * tried the result. Records of two goals name no single one, so they give no link.
 */
export function linksNaming(saved: Saved, runId: RunId): readonly GoalLink[] {
  const naming = saved.records.filter((r) => r.record.runId === runId && isKeyed(r))
  const [first] = naming
  if (first === undefined || !naming.every((r) => sameGoal(first, r))) return []
  // Seed a named use or review with the result it answers. The reader and live manual links can
  // find the rest of the goal without restoring a link that has since been removed.
  const commit = first.answers?.commit ?? null
  return commit === null ? keysAsLinks(first) : [{ kind: 'commit', commit }]
}
