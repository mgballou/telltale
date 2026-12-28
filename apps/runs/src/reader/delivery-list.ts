// `getDeliveryList`: every goal of one project, with the answer "Did it ship?" gives for it.
//
// **One answer.** Each row is what `resolveGoal` says for `openFrom`, and the page a row opens asks
// `resolveGoal` the same thing. Nothing here reads a mark to decide an answer.
//
// **Finding the goals.** A run in scope brings each pull request it worked on, reviewed or merged.
// Failing any, it brings the commits it made. A run a person recorded or linked by hand brings the
// goal of that record. A run that only looked at a pull request brings nothing.
//
// **Range and filters.** They choose the goals, not what a goal counts. A goal is listed when any
// of its runs is in scope, and its answer, attempts and cost still count every one of its runs:
// half a goal would have a wrong answer.

import type { RunId, ScanIndexEntry } from 'agent-logs'

import { checkSaved, linkText, nextText } from '../delivery/goal-store'
import type { Saved } from '../delivery/goal-store'
import { resolveGoal } from '../delivery/resolve-goal'
import type { Ask, Opener } from '../delivery/resolve-goal'
import type { DeliveryNear } from './delivery-near'
import type { DeliveryList, DeliveryListRequest, DeliveryRow, DeliveryView } from './delivery-types'
import { deliveryViewOf, marksIn, pullRequestsOf } from './delivery-view'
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

const madeCommits = (entry: ScanIndexEntry): boolean => marksIn(entry).some((m) => m.kind === 'committed' || m.kind === 'pushed')

/** The openers that bring in every goal `entry` has a part in. */
function openersOf(entry: ScanIndexEntry, near: DeliveryNear, saved: Saved, isLinked: ReadonlySet<string>): readonly Opener[] {
  const run: Opener = { kind: 'run', runId: entry.runId }
  const openers: Opener[] = actedOn(entry).map((address) => ({ kind: 'pull-request', address }))
  const isRecorded = saved.records.some(({ record }) => record.runId === entry.runId)
  if (openers.length === 0 && (((madeCommits(entry) || isRecorded) && pullRequestsOf(entry).length === 0) || isLinked.has(entry.runId))) openers.push(run)
  for (const { commit, record } of saved.records) {
    if (record.runId !== entry.runId) continue
    for (const maker of near.naming(commit)) {
      const own = actedOn(maker)
      if (own.length > 0) openers.push(...own.map((address): Opener => ({ kind: 'pull-request', address })))
      else if (madeCommits(maker)) openers.push({ kind: 'run', runId: maker.runId })
    }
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

/** Two openers name one goal when they lead to the same pull requests and commits. */
const nameOf = (view: DeliveryView, opener: Opener): string => {
  const keys = [...view.pullRequests, ...view.commits.map((c) => c.slice(0, 7))]
  return keys.length === 0 ? linkText(opener) : keys.sort().join(' ')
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
const waitOf = ({ openWait }: DeliveryRow): number => (openWait.kind === 'unmeasured' ? Infinity : openWait.value)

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
  const rows = new Map<string, DeliveryRow>()
  const done = new Set<string>()
  for (const entry of shown) {
    for (const opener of openersOf(entry, near, saved, isLinked)) {
      if (done.has(linkText(opener))) continue
      done.add(linkText(opener))
      const sole = opener.kind === 'run' ? opener.runId : soleRunOf(opener.address, near, isLinked)
      const from: Opener = sole === null ? opener : { kind: 'run', runId: sole }
      const goal = await resolveGoal(ask, from, saved)
      if (!goal.ok) return goal
      const { view } = goal.value
      for (const address of view.pullRequests) done.add(address)
      const id = nameOf(view, from)
      if (rows.has(id) || !view.runs.some((run) => run.roles.some((role) => role !== 'mention'))) continue
      rows.set(id, rowOf(id, view, { runId: sole ?? entry.runId, pullRequest: sole === null ? linkText(opener) : null }, inScope))
    }
  }
  return {
    ok: true,
    value: {
      window: scope.value.window,
      // Least wait first, so the newest handoff leads each group as the newest run leads the runs table.
      rows: [...rows.values()].sort((a, b) => RANK[a.status] - RANK[b.status] || waitOf(a) - waitOf(b) || (a.id < b.id ? -1 : 1)),
      runsInScope: shown.length,
      hasHandoffs: inputs.entries.some((e) => e.projectId === request.projectId && marksIn(e).some((m) => m.kind !== 'looked')),
    },
  }
}
