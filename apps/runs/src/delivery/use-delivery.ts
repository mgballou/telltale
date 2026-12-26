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

const isSameResult = (a: DeliveryAttempt, b: DeliveryAttempt): boolean =>
  a.commit !== null && b.commit !== null ? sameCommit(a.commit, b.commit) : a.runIds.some((id) => b.runIds.includes(id))

const countsAsApproval = (review: DeliveryReview): boolean => review.answer === 'approved' && review.separate && review.confirmed

const answerThatStands = (attempt: DeliveryAttempt | undefined): DeliveryReview | undefined =>
  attempt?.reviews.findLast((review) => review.answer === 'changes-requested' || countsAsApproval(review))

/** The view of one linked pull request or commit, asked for by itself. */
interface Alone {
  readonly link: GoalLink
  readonly view: DeliveryView
}

// The reader makes an attempt from a lone review too, so look for the run that did the work.
const hasWork = ({ view }: Alone): boolean => view.attempts.some((attempt) => attempt.runIds.length > 0)
const hasResult = ({ view }: Alone, attempt: DeliveryAttempt): boolean => view.attempts.some((own) => isSameResult(own, attempt))

/** Whether the logs tie the attempt to one of the pull requests. */
const isTied = (asked: readonly Alone[], attempt: DeliveryAttempt): boolean =>
  asked.some((alone) => alone.link.kind === 'pull-request' && hasResult(alone, attempt))

const aloneFor = (asked: readonly Alone[], pullRequest: string): Alone | undefined =>
  asked.find(({ link }) => link.kind === 'pull-request' && link.address === pullRequest)

/**
 * Whether the logs give the attempt's commit to this pull request and to no other. A push can join
 * two pull requests, and then no log says which of them a commit belongs to: neither owns it.
 */
const owns = ({ view }: Alone, { commit }: DeliveryAttempt): boolean =>
  commit !== null && view.pullRequests.length === 1 && view.attempts.some((own) => own.commit !== null && sameCommit(own.commit, commit))

/** Whether the approval also counts among its own pull request's attempts, and not only where it landed here. */
const countsAlone = ({ view }: Alone, approval: DeliveryReview): boolean =>
  view.attempts.some((own) => own.reviews.some((review) => review.runId === approval.runId && review.at === approval.at && review.pullRequest === approval.pullRequest && countsAsApproval(review)))

/**
 * The view without the approvals that stand on an attempt they do not show to be approved. The
 * reader places a review by time alone, so one of another pull request can stand there.
 *
 * **One rule for refusals.** A pull request's logged approval lifts only a refusal sent to that same
 * pull request, or one recorded by hand on a commit that this pull request alone owns.
 *
 * An approval that leaves any refusal standing is left out, so a refusal that stands is always the
 * last answer. All are judged in one pass, in time order, so the order of `asked` changes nothing.
 */
function withoutStrayApprovals(view: DeliveryView, asked: readonly Alone[]): DeliveryView {
  const attempts = view.attempts.map((attempt) => {
    const tied = isTied(asked, attempt)
    let refusals: readonly DeliveryReview[] = []          // those that nothing has lifted yet
    const reviews = attempt.reviews.filter((review) => {
      if (review.answer === 'changes-requested') refusals = [...refusals, review]
      if (review.answer !== 'approved') return true
      const { pullRequest } = review
      if (pullRequest === null) {
        // The person named the commit, so this one answers every review of it.
        if (countsAsApproval(review)) refusals = []
        return true
      }
      const alone = aloneFor(asked, pullRequest)
      if (attempt.runIds.length > 0 && (alone === undefined || !hasWork(alone))) return false
      if (tied && (alone === undefined || !hasResult(alone, attempt))) return false
      if (!countsAsApproval(review)) return true
      if (alone === undefined || !countsAlone(alone, review)) return false
      const isOwner = owns(alone, attempt)
      refusals = refusals.filter((refusal) => (refusal.pullRequest === null ? !isOwner : refusal.pullRequest !== pullRequest))
      return refusals.length === 0
    })
    return { ...attempt, reviews }
  })
  return { ...view, attempts }
}

/** Why the approval that the reader let stand does not lift `refusal`, which still does. */
function whyNotLifted(asked: readonly Alone[], attempt: DeliveryAttempt, approval: DeliveryReview, refusal: DeliveryReview): string {
  const name = `The approval of ${String(approval.pullRequest)}`
  const alone = approval.pullRequest === null ? undefined : aloneFor(asked, approval.pullRequest)
  const why = alone !== undefined && owns(alone, attempt)
    ? `${name} does not answer every review of this result`
    : isTied(asked, attempt) && (alone === undefined || !hasResult(alone, attempt))
      ? `${name} was given for another result`
      : `The logs do not show that ${name.replace('The', 'the')} was given for this result`
  return refusal.confirmed
    ? `${why}, and a review asked for changes to this one`
    : `${why}, and the log does not show whether a review that asks for changes to this one was sent`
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
  const lastCommit = view.attempts.at(-1)?.commit ?? null
  if (lastCommit !== null && [...uncounted].some(({ commit }) => sameCommit(commit, lastCommit))) {
    view = unsureOf(view, 'use', `An answer recorded for ${lastCommit.slice(0, 7)} could not be placed in time, and it could change this`, 'Remove the entry that is not counted, or record it again.')
  }
  // The run a page is opened from can bring a pull request of its own, so check those too.
  const manual = new Set([...goal.active].map(({ link }) => linkText(link)))
  const others = keysAsLinks({ pullRequests: view.pullRequests, commits: [] }).filter((link) => !manual.has(linkText(link)))
  // Two runs can hold the same link, and neither that nor the order the links were made in may
  // change what the page says: ask once for each, those the person can remove first.
  const byName = new Map([...[...goal.active].map((saved) => saved.link), ...others].map((link) => [linkText(link), link]))
  const names = [...byName.keys()].sort((a, b) => Number(manual.has(b)) - Number(manual.has(a)) || (a < b ? -1 : 1))
  const asked: Alone[] = []
  for (const link of names.flatMap((name) => byName.get(name) ?? [])) {
    const reply = await ask([link])
    if (!reply.ok) return failed(reply.error)
    asked.push({ link, view: reply.value })
  }

  const placed = view
  view = withoutStrayApprovals(placed, asked)
  const last = view.attempts.at(-1)
  // Only a review that asked for changes can turn the answer: with approvals alone left, it stays.
  const [before, stands] = [answerThatStands(placed.attempts.at(-1)), answerThatStands(last)]
  if (last !== undefined && before?.answer === 'approved' && stands?.answer === 'changes-requested' && view.status !== 'not-shipped') {
    view = unsureOf(view, 'review', whyNotLifted(asked, last, before, stands), 'Correct the last attempt, or have a separate run review it again and record its answer.')
  }

  let unplaced: Alone | null = null
  for (const alone of asked.filter((alone) => !hasWork(alone))) {
    const { link } = alone
    const isOwn = (review: DeliveryReview): boolean => link.kind === 'pull-request' && review.pullRequest === link.address
    const answersLast = placed.attempts.at(-1)?.reviews.some((review) => isOwn(review) && review.answer !== 'commented') === true
    const approved = placed.attempts.some((attempt) => attempt.runIds.length > 0 && attempt.reviews.some((review) => isOwn(review) && review.answer === 'approved'))
    // Refused, the linked result did not ship either, whichever attempt it is. Refused before the
    // last attempt, it is the result which that attempt corrects. But a merge since then may have
    // taken in a later result, and like an approval it does not say which.
    const merged = alone.view.status === 'not-shipped' && last !== undefined && alone.view.merges.some((merge) => merge.at >= last.at)
    if (alone.view.status === 'not-shipped' && (view.status === 'not-shipped' || (!answersLast && !merged))) continue
    if (approved || ((merged || manual.has(linkText(link))) && view.status !== 'unknown')) unplaced ??= alone
  }
  if (unplaced !== null) {
    const name = linkText(unplaced.link)
    const [what, joins] = manual.has(name) ? [`the linked ${name}`, `link to ${name}`] : [name, `link that joins ${name} to this result`]
    // Where only the makers of an attempt brought the pull request, the link holds their own work:
    // without it the page would lose the attempt and keep the pull request.
    const origins = new Set<string>([runId, ...[...goal.active].map(({ openedFrom }) => openedFrom)])
    const makers = new Set(view.attempts.flatMap((attempt) => attempt.runIds))
    const brought = unplaced.view.runs.filter((run) => origins.has(run.runId))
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
