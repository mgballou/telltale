// `getDeliveryView` for the goal one run belongs to, with what the person recorded about it.
// Resolve log and manual links before selecting answers. Refresh when the index or storage changes.

import { instant, runId as runIdOf, sameCommit } from 'agent-logs'
import type { RunId } from 'agent-logs'
import { useEffect, useState } from 'react'

import type { ApiError, ReaderClient } from '../reader/api'
import type { DeliveryAttempt, DeliveryReview, DeliveryView, GoalLink } from '../reader/delivery-types'
import { answersFor, commitsNaming, hasLink, isKeyed, keysAsLinks, linkText, misplacedIn, unsureOf } from './goal-store'
import type { Saved, SavedAnswer, SavedLink } from './goal-store'

export type DeliveryState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'view'; readonly view: DeliveryView; readonly links: readonly SavedLink[]; readonly records: readonly SavedAnswer[]; readonly uncounted: ReadonlySet<SavedAnswer> }
  | { readonly kind: 'error'; readonly text: string }

const LOADING: DeliveryState = { kind: 'loading' }

function errorText(error: ApiError): string {
  if (error.kind === 'not-found') return 'Run not found. It may not be indexed yet; the page asks again when the index changes.'
  if (error.kind === 'invalid-request') return `The reader refused this goal: ${error.why}`
  return `Could not answer for this run (${error.kind}).`
}

type Ask = (links: readonly GoalLink[], answers?: readonly SavedAnswer[]) => ReturnType<ReaderClient['getDeliveryView']>

interface Goal {
  readonly view: DeliveryView
  readonly links: readonly GoalLink[]             // all that the reader was asked with
  readonly active: ReadonlySet<SavedLink>         // the manual ones among them
}

/** The goal `runId` belongs to, by its log, the manual links and `seed`. */
async function goalOf(ask: Ask, runId: RunId, saved: Saved, seed: readonly GoalLink[]): Promise<Goal | ApiError> {
  const active = new Set(saved.links.filter((link) => link.openedFrom === runId))
  const links: GoalLink[] = [{ kind: 'run', runId }, ...[...active].map(({ link }) => link), ...seed]
  let reply = await ask(links)
  if (!reply.ok) return reply.error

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
    let grew = false
    for (const origin of origins) {
      followed.add(origin)
      const group = saved.links.filter(({ openedFrom }) => openedFrom === origin)
      const targets = group.map(({ link }) => link)
      const source = await ask([{ kind: 'run', runId: runIdOf(origin) }, ...targets])
      // A stored link can outlive its source log.
      if (!source.ok && source.error.kind === 'not-found') continue
      if (!source.ok) return source.error
      for (const link of group) active.add(link)
      links.push(...targets, ...keysAsLinks(source.value))
      grew = true
    }
    if (!grew) return { view, links, active }
    reply = await ask(links)
    if (!reply.ok) return reply.error
  }
}

const isSameReview = (a: DeliveryReview, b: DeliveryReview): boolean =>
  a.runId === b.runId && a.at === b.at && a.answer === b.answer && a.confirmed === b.confirmed && a.source === b.source

const isSameResult = (a: DeliveryAttempt, b: DeliveryAttempt): boolean =>
  a.commit !== null && b.commit !== null ? sameCommit(a.commit, b.commit) : a.runIds.some((id) => b.runIds.includes(id))

const countsAsApproval = (review: DeliveryReview): boolean => review.answer === 'approved' && review.separate && review.confirmed

/** Whether `review` is an approval that would lift a refusal of `attempt` that is not among `answers`. */
function liftsOther(attempt: DeliveryAttempt, review: DeliveryReview, answers: readonly DeliveryReview[]): boolean {
  if (!countsAsApproval(review)) return false
  let refused = false
  for (const earlier of attempt.reviews) {
    if (earlier === review) break
    if (answers.some((answer) => isSameReview(earlier, answer))) continue
    if (earlier.answer === 'changes-requested') refused = true
    else if (countsAsApproval(earlier)) refused = false
  }
  return refused
}

/**
 * The view without the approvals among `answers` that stand on an attempt they are not `for`. The
 * reader places a review by time alone, so one of another pull request can stand there.
 */
function withoutApprovals(view: DeliveryView, answers: readonly DeliveryReview[], isFor: (attempt: DeliveryAttempt, review: DeliveryReview) => boolean): DeliveryView {
  // One command can approve two pull requests, so each answer takes out one review at most.
  const approvals = answers.filter(({ answer }) => answer === 'approved')
  const left = [...approvals]
  const attempts = view.attempts.map((attempt) => ({
    ...attempt,
    reviews: attempt.reviews.filter((review) => {
      if (isFor(attempt, review)) return true
      const i = left.findIndex((answer) => isSameReview(review, answer))
      if (i === -1) return true
      left.splice(i, 1)
      return false
    }),
  }))
  return left.length < approvals.length ? { ...view, attempts } : view
}

async function askFor(client: ReaderClient, runId: RunId, saved: Saved, signal: AbortSignal): Promise<DeliveryState> {
  const ask: Ask = (links, answers = []) =>
    client.getDeliveryView({ goal: { asked: null, links, records: answers.map((a) => a.record) }, asOf: instant(Date.now()) }, { signal })
  const failed = (error: ApiError): DeliveryState => ({ kind: 'error', text: errorText(error) })

  let goal = await goalOf(ask, runId, saved, [])
  if ('kind' in goal) return failed(goal)
  if (!isKeyed(goal.view) && goal.view.gaps.length === 0) {
    // The run's own log ties it to nothing, but it may be recorded as having tried a result.
    // Results of two goals name no single one, so then it stays without a goal.
    const named = commitsNaming(saved, runId).map((commit): GoalLink => ({ kind: 'commit', commit }))
    if (named.length > 0) {
      const seeded = await goalOf(ask, runId, saved, named.slice(0, 1))
      if ('kind' in seeded) return failed(seeded)
      if (named.every((link) => hasLink(seeded.view, link))) goal = seeded
    }
  }

  let { view } = goal
  const records = answersFor(saved, view)
  const uncounted = new Set<SavedAnswer>()
  for (let done = records.length === 0; !done; ) {
    const counted = records.filter((r) => !uncounted.has(r))
    const reply = await ask(goal.links, counted)
    if (!reply.ok) return failed(reply.error)
    view = reply.value
    const misplaced = misplacedIn(view, counted)
    if (misplaced === null) done = true
    else uncounted.add(misplaced)
  }

  // What is left out can still turn the answer: say so in place of the answer.
  const last = view.attempts.at(-1)?.commit ?? null
  if (last !== null && [...uncounted].some(({ commit }) => sameCommit(commit, last))) {
    view = unsureOf(view, 'use', `An answer recorded for ${last.slice(0, 7)} could not be placed in time, and it could change this`, 'Remove the entry that is not counted, or record it again.')
  }
  // The run a page is opened from can bring a pull request of its own, so check those too.
  const manual = new Set([...goal.active].map(({ link }) => linkText(link)))
  const others = keysAsLinks({ pullRequests: view.pullRequests, commits: [] }).filter((link) => !manual.has(linkText(link)))
  const asked: { readonly link: GoalLink; readonly alone: DeliveryView }[] = []
  for (const link of [...[...goal.active].map((saved) => saved.link), ...others]) {
    const reply = await ask([link])
    if (!reply.ok) return failed(reply.error)
    asked.push({ link, alone: reply.value })
  }
  let unplaced: (typeof asked)[number] | null = null
  for (const { link, alone } of asked) {
    const answers = alone.attempts.flatMap((attempt) => attempt.reviews).filter((review) => review.answer !== 'commented')
    // The reader makes an attempt from a lone review too, so look for the run that did the work.
    if (alone.attempts.some((attempt) => attempt.runIds.length > 0)) {
      if (link.kind !== 'pull-request') continue
      // An attempt that the logs tie to no pull request can still be this one's, by a manual link.
      // That is too little to lift a refusal which is not this pull request's own.
      const isTied = (attempt: DeliveryAttempt): boolean =>
        asked.some((other) => other.link.kind === 'pull-request' && other.alone.attempts.some((own) => isSameResult(own, attempt)))
      const kept = withoutApprovals(view, answers, (attempt, review) => alone.attempts.some((own) => isSameResult(own, attempt))
        || (!isTied(attempt) && !liftsOther(attempt, review, answers)))
      const last = kept.attempts.at(-1)
      const standing = last?.reviews.findLast((r) => r.answer === 'changes-requested' || countsAsApproval(r))
      const why = last !== undefined && isTied(last)
        ? `The approval of ${link.address} was given for another result`
        : `The logs do not show that the approval of ${link.address} was given for this result`
      view = kept !== view && view.status !== 'not-shipped' && standing?.answer === 'changes-requested'
        ? unsureOf(kept, 'review', `${why}, and a review asked for changes to this one`, 'Correct the last attempt, or have a separate run review it again.')
        : kept
      continue
    }
    const answersLast = answers.some((answer) => view.attempts.at(-1)?.reviews.some((review) => isSameReview(review, answer)))
    const kept = withoutApprovals(view, answers, (attempt) => attempt.runIds.length === 0)
    const approved = kept !== view
    view = kept
    // Refused, the linked result did not ship either, whichever attempt it is. Refused before the
    // last attempt, it is the result which that attempt corrects. But a merge since then may have
    // taken in a later result, and like an approval it does not say which.
    const lastAt = view.attempts.at(-1)?.at ?? null
    const merged = alone.status === 'not-shipped' && lastAt !== null && alone.merges.some((merge) => merge.at >= lastAt)
    if (alone.status === 'not-shipped' && (view.status === 'not-shipped' || (!answersLast && !merged))) continue
    if (approved || ((merged || manual.has(linkText(link))) && view.status !== 'unknown')) unplaced ??= { link, alone }
  }
  if (unplaced !== null) {
    const name = linkText(unplaced.link)
    const [what, joins] = manual.has(name) ? [`the linked ${name}`, `link to ${name}`] : [name, `link that joins ${name} to this result`]
    // Where only the makers of an attempt brought the pull request, the link holds their own work:
    // without it the page would lose the attempt and keep the pull request.
    const origins = new Set<string>([runId, ...[...goal.active].map(({ openedFrom }) => openedFrom)])
    const makers = new Set(view.attempts.flatMap((attempt) => attempt.runIds))
    const brought = unplaced.alone.runs.filter((run) => origins.has(run.runId))
    const keepsLink = !manual.has(name) && brought.length > 0 && brought.every((run) => makers.has(run.runId))
    view = unsureOf(view, 'attempt', `No log shows any work for ${what}, so it could be a later result that nobody has tried`,
      keepsLink ? `Look again once a run's log shows work for ${name}.` : `Remove the ${joins}, or look again once a run's log shows it.`)
  }
  return { kind: 'view', view, links: [...goal.active], records, uncounted }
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
