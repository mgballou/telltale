// `getDeliveryList`: every goal of one project, with the answer "Did it ship?" gives for it.
//
// **One answer.** Each row is what `resolveGoal` says for `openFrom`, and the page a row opens asks
// `resolveGoal` the same thing. Nothing here reads a mark to decide an answer.
//
// **Finding the goals.** A run in scope brings each pull request it worked on, reviewed or merged,
// by name or through a commit that work ties to one. A run whose own work is tied to none brings
// its commits as a goal, even when it also reviewed or looked at a pull request. A run a person
// recorded or linked by hand brings the goal of that record. To only look brings nothing.
//
// **Nothing decided is left out.** A run that names no pull request can go on past the commit that a
// pull request holds, and a link made by hand can join goals. So once those goals are listed, each
// such run's own page is asked too, then each commit with an answer recorded on it. What they say is
// listed where no row says it yet: work with no pull request, a refusal, or a recorded answer.
//
// **Range and filters.** They choose the goals, not what a goal counts. A goal is listed when any
// of its runs is in scope, and its answer, attempts and cost still count every one of its runs:
// half a goal would have a wrong answer.

import { sameCommit } from 'agent-logs'
import type { RunId, ScanIndexEntry } from 'agent-logs'

import { checkSaved, linkText, nextText } from '../delivery/goal-store'
import type { Saved, SavedAnswer } from '../delivery/goal-store'
import { resolveGoal } from '../delivery/resolve-goal'
import type { Ask, Opener, Resolved } from '../delivery/resolve-goal'
import type { ApiError } from './api'
import type { DeliveryNear } from './delivery-near'
import type { DeliveryList, DeliveryListRequest, DeliveryRow, DeliveryView } from './delivery-types'
import { deliveryViewOf, isWork, marksIn, pullRequestsOf } from './delivery-view'
import { checkProjectScope, projectScopeOf } from './project-view'
import type { ProjectInputs } from './project-view'
import type { Checked } from './wire'
import { isObject } from './wire'

export function checkDeliveryListRequest(params: unknown): Checked<DeliveryListRequest> {
  const scope = checkProjectScope(params)
  if (!scope.ok) return scope
  return { ok: true, value: { ...scope.value, saved: checkSaved(isObject(params) ? params['saved'] : null) } }
}

/** The pull requests a run did something to. To look at one is not that. */
const actedOn = (entry: ScanIndexEntry): readonly string[] => [
  ...new Set(marksIn(entry).flatMap((m) => (m.kind !== 'looked' && m.kind !== 'committed' && m.pullRequest !== null ? [m.pullRequest] : []))),
]

/** The commits a run handed over, the last one last, each as long as the run spells it. A push hands over the one it ends on. */
function commitsOf(entry: ScanIndexEntry): readonly string[] {
  const commits = marksIn(entry).filter(isWork).map((m) => (m.kind === 'pushed' ? m.to : m.commit)).filter((commit) => commit !== null)
  return commits.map((commit) => commits.reduce((long, c) => (c.length > long.length && c.startsWith(long) ? c : long), commit))
}

const byAddress = (address: string): Opener => ({ kind: 'pull-request', address })

/** The goals `entry` has a part in by its own log. */
function loggedOpeners(entry: ScanIndexEntry, near: DeliveryNear, isLinked: ReadonlySet<string>): readonly Opener[] {
  const commits = commitsOf(entry)
  const worked = new Set(marksIn(entry).flatMap((m) => (isWork(m) && m.kind !== 'committed' && m.pullRequest !== null ? [m.pullRequest] : [])))
  for (const commit of commits) for (const address of near.pullRequestsWith(commit)) worked.add(address)
  const named = pullRequestsOf(entry)
  const openers: Opener[] = [...new Set([...worked, ...actedOn(entry)])].map(byAddress)
  const last = commits.at(-1)
  if (last === undefined) return openers
  // Where its log also names a pull request, the run's own page is about that one, not its commits.
  // A link made by hand is kept with the run, so then that page is a goal as well.
  if (isLinked.has(entry.runId) && named.some((address) => !worked.has(address))) openers.push({ kind: 'run', runId: entry.runId })
  // Commits beside a pull request of the run's own are taken as steps toward it, not as more goals.
  if (worked.size > 0) return openers
  return [...openers, named.length === 0 ? { kind: 'run', runId: entry.runId } : { kind: 'commit', commit: last }]
}

/**
 * Whether the run's own page can say more than the goals of its pull requests do: it has a link or
 * an answer made by hand, or its log shows commits and names no pull request.
 */
const hasOwnPage = (entry: ScanIndexEntry, saved: Saved, isLinked: ReadonlySet<string>): boolean =>
  isLinked.has(entry.runId) ||
  saved.records.some(({ record }) => record.runId === entry.runId) ||
  (pullRequestsOf(entry).length === 0 && commitsOf(entry).length > 0)

/** The openers that bring in the goals `entry` has a part in. */
function openersOf(entry: ScanIndexEntry, near: DeliveryNear, saved: Saved, isLinked: ReadonlySet<string>): readonly Opener[] {
  const openers = [...loggedOpeners(entry, near, isLinked)]
  if (openers.length === 0 && isLinked.has(entry.runId)) openers.push({ kind: 'run', runId: entry.runId })
  for (const { commit, record } of saved.records) {
    if (record.runId !== entry.runId) continue
    const tied = near.pullRequestsWith(commit)
    if (tied.length > 0) openers.push(...tied.map(byAddress))
    else for (const maker of near.namingCommit(commit)) openers.push(...loggedOpeners(maker, near, isLinked))
  }
  return openers
}

/**
 * The run a page can open this pull request from, or null when each of its runs names another goal
 * too. A run that a person linked by hand to something else brings that along, so it is no use here
 * unless its links already belong to this goal.
 */
function soleRunOf(address: string, near: DeliveryNear, isLinked: ReadonlySet<string>): RunId | null {
  const runs = near.naming(address).filter((entry) => {
    const own = pullRequestsOf(entry)
    if (own.length !== 1 || own[0] !== address) return false
    const acted = actedOn(entry)
    return !isLinked.has(entry.runId) || (acted.length === 1 && acted[0] === address)
  })
  const best = runs.find((entry) => marksIn(entry).some((m) => (m.kind === 'opened' || m.kind === 'pushed') && m.pullRequest === address))
  return (best ?? runs[0])?.runId ?? null
}

const nameOf = (view: DeliveryView, opener: Opener, spell = (commit: string): string => commit): string => {
  const keys = [...view.pullRequests, ...view.commits.map(spell)]
  return keys.length === 0 ? linkText(opener) : keys.sort().join(' ')
}

/** The refusal or failed use that a Not shipped answer rests on, as text to compare. */
function refusalOf({ status, brokenHandoff, attempts }: DeliveryView): string | null {
  const last = attempts.at(-1)
  if (status !== 'not-shipped' || last === undefined) return null
  return JSON.stringify(brokenHandoff?.step === 'use'
    ? last.uses.findLast((use) => use.counts.kind === 'yes')
    : last.reviews.findLast((review) => review.answer === 'changes-requested'))
}

/** Whether the page counts this recorded answer. One that lacks a link answers nothing. */
const isCounted = ({ view, uncounted }: Resolved, answer: SavedAnswer): boolean => view.gaps.length === 0 && !uncounted.has(answer)

interface Found {
  readonly goal: Resolved
  readonly from: Opener
  readonly openFrom: DeliveryRow['openFrom']
}

/** The goals of the list, each once. */
class Listed {
  readonly #byStart = new Map<string, Found[]>()
  readonly #refusals = new Set<string>()
  readonly #counted = new Set<SavedAnswer>()
  readonly #shown = new Set<SavedAnswer>()

  /**
   * Two openers name one goal when they lead to the same pull requests and commits. A commit that a
   * person recorded can be spelled longer than any log spells it, so the texts alone do not say so.
   *
   * Their pages can still differ: that of a run which does not say which pull request it is about
   * reads Unknown. So a refusal stands over any other answer, and an answer over a missing link.
   */
  add(found: Found): void {
    const { view } = found.goal
    const start = nameOf(view, found.from, (commit) => commit.slice(0, 7))
    const held = this.#byStart.get(start) ?? []
    this.#byStart.set(start, held)
    const isHeld = ({ goal: { view: { commits } } }: Found): boolean =>
      commits.every((commit) => view.commits.some((c) => sameCommit(c, commit))) && view.commits.every((commit) => commits.some((c) => sameCommit(c, commit)))
    const rank = ({ goal: { view: { status, gaps } } }: Found): number => (status === 'not-shipped' ? 2 : gaps.length === 0 ? 1 : 0)
    // A short id can stand for two commits, so an answer replaces only one with the very same names.
    const name = nameOf(view, found.from)
    const same = held.findIndex((other) => nameOf(other.goal.view, other.from) === name)
    const other = held[same]
    if (other !== undefined) {
      if (rank(found) <= rank(other)) return
      held[same] = found
    } else if (held.some((h) => isHeld(h) && h.goal.view.status === view.status)) return
    else held.push(found)

    const refusal = refusalOf(view)
    if (refusal !== null) this.#refusals.add(refusal)
    for (const answer of found.goal.records) (isCounted(found.goal, answer) ? this.#counted : this.#shown).add(answer)
  }

  /** True when a row that reads Not shipped rests on the same refusal or failed use. */
  hasRefusal(view: DeliveryView): boolean {
    const refusal = refusalOf(view)
    return refusal !== null && this.#refusals.has(refusal)
  }

  /** True when a row counts this recorded answer. */
  counts(answer: SavedAnswer): boolean {
    return this.#counted.has(answer)
  }

  /** True when this page counts a recorded answer that no row counts, or has one that no row has. */
  lacksAnswerOf(goal: Resolved): boolean {
    return goal.records.some((answer) => !this.#counted.has(answer) && (isCounted(goal, answer) || !this.#shown.has(answer)))
  }

  all(): readonly Found[] {
    return [...this.#byStart.values()].flat()
  }
}

function rowOf(id: string, view: DeliveryView, openFrom: DeliveryRow['openFrom'], inScope: ReadonlySet<RunId>): DeliveryRow {
  const counted = view.runs.filter((run) => run.roles.some((role) => role !== 'mention'))
  return {
    id,
    openFrom,
    asked: view.asked,
    status: view.status,
    why: view.why,
    brokenHandoff: view.brokenHandoff,
    next: nextText(view),
    attempts: view.attempts.length,
    openWait: view.totals.openWait,
    runCount: counted.length,
    outOfScope: counted.filter((run) => !inScope.has(run.runId)).length,
    tokens: view.totals.tokens,
    costEstimate: view.totals.costEstimate,
  }
}

const RANK = { 'not-shipped': 0, unknown: 1, shipped: 2 } as const
const waitOf = ({ openWait }: DeliveryRow): number => (openWait.kind === 'unmeasured' ? -1 : openWait.value)

export async function deliveryListOf(request: DeliveryListRequest, inputs: ProjectInputs & { readonly near: DeliveryNear }): Promise<Checked<DeliveryList>> {
  const scope = projectScopeOf(request, inputs)
  if (!scope.ok) return scope
  const { near } = inputs
  const { saved, asOf } = request
  const ask: Ask = (links, answers = []) => {
    const goal = { asked: null, links, records: answers.map((a) => a.record) }
    return Promise.resolve(deliveryViewOf({ goal, asOf }, { entries: near.of(goal) }))
  }

  const isLinked = new Set<string>(saved.links.map((link) => link.openedFrom))
  const shown = scope.value.runs.filter((run) => run.visible).map((run) => run.entry)
  const inScope = new Set(shown.map((entry) => entry.runId))
  const listed = new Listed()
  const done = new Set<string>()
  /** Asks for the page of `from`, and lists its goal when `isNew` says so. */
  const list = async (from: Opener, openFrom: DeliveryRow['openFrom'], isNew: (goal: Resolved) => boolean = () => true): Promise<ApiError | null> => {
    done.add(linkText(from))
    const goal = await resolveGoal(ask, from, saved)
    if (!goal.ok) return goal.error
    const hasPart = goal.value.view.runs.some((run) => run.roles.some((role) => role !== 'mention'))
    if (hasPart && isNew(goal.value)) listed.add({ goal: goal.value, from, openFrom })
    return null
  }

  for (const entry of shown) {
    for (const opener of openersOf(entry, near, saved, isLinked)) {
      if (done.has(linkText(opener))) continue
      done.add(linkText(opener))
      const sole = opener.kind === 'run' ? opener.runId : opener.kind === 'commit' ? null : soleRunOf(opener.address, near, isLinked)
      const error = sole === null
        ? await list(opener, { runId: entry.runId, goal: linkText(opener) })
        : await list({ kind: 'run', runId: sole }, { runId: sole, goal: null })
      if (error !== null) return { ok: false, error }
    }
  }

  const addsTo = (goal: Resolved): boolean =>
    goal.view.pullRequests.length === 0 || listed.lacksAnswerOf(goal) || (goal.view.status === 'not-shipped' && !listed.hasRefusal(goal.view))
  // The run that made a commit says more about it than the one that tried it, so it goes first.
  const own = shown.filter((entry) => hasOwnPage(entry, saved, isLinked))
  for (const { runId } of [...own.filter((entry) => commitsOf(entry).length > 0), ...own.filter((entry) => commitsOf(entry).length === 0)]) {
    if (done.has(runId)) continue
    const error = await list({ kind: 'run', runId }, { runId, goal: null }, addsTo)
    if (error !== null) return { ok: false, error }
  }
  for (const answer of saved.records) {
    const { commit, record } = answer
    if (listed.counts(answer) || done.has(commit)) continue
    const maker = near.namingCommit(commit).find((entry) => inScope.has(entry.runId) && commitsOf(entry).some((c) => sameCommit(c, commit)))?.runId
    const runId = maker ?? (record.runId !== null && inScope.has(record.runId) ? record.runId : undefined)
    if (runId === undefined) continue
    const error = await list({ kind: 'commit', commit }, { runId, goal: commit }, (goal) => listed.lacksAnswerOf(goal))
    if (error !== null) return { ok: false, error }
  }

  const rows = listed.all().map(({ goal: { view }, from, openFrom }) => rowOf(nameOf(view, from), view, openFrom, inScope))
  return {
    ok: true,
    value: {
      window: scope.value.window,
      // Longest wait first: what the list is for is the work everyone has forgotten.
      rows: rows.sort((a, b) => RANK[a.status] - RANK[b.status] || waitOf(b) - waitOf(a) || (a.id < b.id ? -1 : 1)),
      runsInScope: shown.length,
      hasHandoffs: inputs.entries.some((e) => e.projectId === request.projectId && marksIn(e).some((m) => m.kind !== 'looked')),
    },
  }
}
