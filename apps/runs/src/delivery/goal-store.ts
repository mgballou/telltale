// What a person recorded about a goal by hand: a link the logs lack, a use, a review's answer.
// No log says "I used it and it worked", so without these no goal could ever read as shipped.
//
// The reader keeps no goals. The records stay in the app's own web storage, on this machine.
// A link joins the run it was added from to a pull request or commit.
//
// **One rule for answers.** A use or a review is kept with the commit it was given for, and counts
// only for an attempt that hands over that commit. A pull request, a run and a time can each stand
// for more than one result, so none of them says which result an answer meant. An attempt whose
// commit no log shows takes no recorded answer, and the page says so.

import { commitId, instant, sameCommit } from 'agent-logs'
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

/** A use or a review. That a run did the work is not one: it names no commit. */
export type Answer = Exclude<GoalRecord, { kind: 'attempt' }>

export interface SavedAnswer {
  readonly commit: string                         // the result it was given for
  readonly record: Answer
}

export interface Saved {
  readonly links: readonly SavedLink[]
  readonly records: readonly SavedAnswer[]
}

export const STORE_KEY = 'telltale:goals'
export const NOTHING_SAVED: Saved = { links: [], records: [] }

/** An answer to the result `commit`. A use names the commit to the reader too, which checks it. */
export const answerFor = (commit: string, record: Answer): SavedAnswer =>
  ({ commit, record: record.kind === 'use' ? { ...record, commit } : record })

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
    records: items(raw['records']).flatMap(({ commit, record }) => {
      const [checked] = goalOf([], [record]).records
      const known = typeof commit === 'string' ? commitId(commit) : null
      return checked === undefined || checked.kind === 'attempt' || known === null ? [] : [answerFor(known, checked)]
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

export function hasLink(keys: GoalKeys, link: GoalLink): boolean {
  if (link.kind === 'pull-request') return keys.pullRequests.includes(link.address)
  return link.kind === 'commit' && keys.commits.some((commit) => sameCommit(commit, link.commit))
}

export const linkText = (link: GoalLink): string =>
  link.kind === 'pull-request' ? link.address : link.kind === 'commit' ? link.commit : link.runId

export function keysAsLinks(keys: GoalKeys): readonly GoalLink[] {
  return [
    ...keys.pullRequests.map((address): GoalLink => ({ kind: 'pull-request', address })),
    ...keys.commits.map((commit): GoalLink => ({ kind: 'commit', commit })),
  ]
}

/** The answers given for a commit of this goal. */
export const answersFor = (saved: Saved, keys: GoalKeys): readonly SavedAnswer[] =>
  saved.records.filter(({ commit }) => keys.commits.some((c) => sameCommit(c, commit)))

/** The commits this run was recorded as having used or reviewed. */
export const commitsNaming = (saved: Saved, runId: RunId): readonly string[] =>
  saved.records.filter(({ record }) => record.runId === runId).map(({ commit }) => commit)

/**
 * The earliest answer that `view`, asked with these answers, does not hold on its own commit. The
 * reader places an answer by time alone. One at a time, since an answer in the wrong place also
 * moves those after it.
 */
export function misplacedIn(view: DeliveryView, answers: readonly SavedAnswer[]): SavedAnswer | null {
  let first: { readonly answer: SavedAnswer; readonly at: number } | null = null
  for (const answer of answers) {
    const { commit, record } = answer
    const found = view.runs.find((run) => run.runId === record.runId)?.found
    const at = record.at ?? (found?.kind === 'indexed' ? (record.kind === 'use' ? found.startedAt : found.endedAt) : null)
    const holder = view.attempts.find((attempt) => record.kind === 'use'
      ? attempt.uses.some((u) => u.runId === record.runId && u.at === at && u.result === record.result && u.commit === record.commit)
      : attempt.reviews.some((r) => r.runId === record.runId && r.at === at && r.answer === record.answer))
    if (holder?.commit != null && sameCommit(holder.commit, commit)) continue
    const time = holder === undefined || at === null ? Infinity : at
    if (first === null || time < first.at) first = { answer, at: time }
  }
  return first?.answer ?? null
}

/** Why no answer can be recorded for the last attempt, or null when one can. */
export function noAnswerWhy({ attempts }: DeliveryView): string | null {
  const last = attempts.at(-1)
  if (last === undefined) return 'No log shows an attempt yet, so there is no result to record an answer for.'
  if (last.commit !== null) return null
  const name = `attempt ${String(last.number)}`
  return `No log shows the commit of ${name}, so an answer recorded here could later count for another result. Hand ${name} over again in a run whose log shows the commit.`
}

/** The view when something recorded could turn its answer either way: no answer, and why. */
export function unsureOf(view: DeliveryView, step: 'attempt' | 'review' | 'use', why: string, next: string): DeliveryView {
  const last = view.attempts.at(-1)
  return {
    ...view,
    status: 'unknown',
    why,
    brokenHandoff: { step, state: 'unproven', attempt: last?.number ?? null, runId: last?.runIds.at(-1) ?? null, why },
    next: { kind: 'link', text: next },
    totals: {
      ...view.totals,
      openWait: view.status === 'shipped' ? { kind: 'unmeasured', why: 'It is not known whether this shipped' } : view.totals.openWait,
      costPerDelivery: { kind: 'undefined', why: 'No delivery is verified, so there is nothing to divide the cost by' },
    },
  }
}
