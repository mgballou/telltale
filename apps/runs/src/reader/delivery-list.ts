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
// **Range and filters.** They choose the goals, not what a goal counts. A goal is listed when any
// of its runs is in scope, and its answer, attempts and cost still count every one of its runs:
// half a goal would have a wrong answer.

import { sameCommit } from 'agent-logs'
import type { RunId, ScanIndexEntry } from 'agent-logs'

import { checkSaved, linkText, nextText } from '../delivery/goal-store'
import type { Saved } from '../delivery/goal-store'
import { resolveGoal } from '../delivery/resolve-goal'
import type { Ask, Opener } from '../delivery/resolve-goal'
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

/** The openers that bring in every goal `entry` has a part in. */
function openersOf(entry: ScanIndexEntry, near: DeliveryNear, saved: Saved, isLinked: ReadonlySet<string>): readonly Opener[] {
  const run: Opener = { kind: 'run', runId: entry.runId }
  const openers = [...loggedOpeners(entry, near, isLinked)]
  const isRecorded = saved.records.some(({ record }) => record.runId === entry.runId)
  if (openers.length === 0 && ((isRecorded && pullRequestsOf(entry).length === 0) || isLinked.has(entry.runId))) openers.push(run)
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

/**
 * Two openers name one goal when they lead to the same pull requests and commits. A commit that a
 * person recorded can be spelled longer than any log spells it, so the texts alone do not say so.
 */
class Listed {
  readonly #byStart = new Map<string, (readonly string[])[]>()

  /** True when no goal with these pull requests and commits was added before. */
  add(view: DeliveryView, opener: Opener): boolean {
    const start = nameOf(view, opener, (commit) => commit.slice(0, 7))
    const held = this.#byStart.get(start) ?? []
    const isHeld = (commits: readonly string[]): boolean =>
      commits.every((commit) => view.commits.some((c) => sameCommit(c, commit))) && view.commits.every((commit) => commits.some((c) => sameCommit(c, commit)))
    if (held.some(isHeld)) return false
    this.#byStart.set(start, [...held, view.commits])
    return true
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
  const rows: DeliveryRow[] = []
  const listed = new Listed()
  const done = new Set<string>()
  for (const entry of shown) {
    for (const opener of openersOf(entry, near, saved, isLinked)) {
      if (done.has(linkText(opener))) continue
      done.add(linkText(opener))
      const sole = opener.kind === 'run' ? opener.runId : opener.kind === 'commit' ? null : soleRunOf(opener.address, near, isLinked)
      const from: Opener = sole === null ? opener : { kind: 'run', runId: sole }
      const goal = await resolveGoal(ask, from, saved)
      if (!goal.ok) return goal
      const { view } = goal.value
      // Work whose commit no pull request's goal takes in can still name one, so that one stays to do.
      if (opener.kind === 'pull-request') for (const address of view.pullRequests) done.add(address)
      if (!view.runs.some((run) => run.roles.some((role) => role !== 'mention')) || !listed.add(view, from)) continue
      rows.push(rowOf(nameOf(view, from), view, { runId: sole ?? entry.runId, goal: sole === null ? linkText(opener) : null }, inScope))
    }
  }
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
