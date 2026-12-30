// `getDeliveryList` over made-up logs and generated marks. The one rule that matters: a row and the
// page it opens give the same answer. No real log, name or figure.

import { duration, instant, runId, sameCommit } from 'agent-logs'
import type { DeliveryMark, RunId, ScanIndexEntry } from 'agent-logs'
import { afterEach, describe, expect, it } from 'vitest'

import { answerFor, nextText, NOTHING_SAVED } from '../src/delivery/goal-store'
import type { Saved, SavedAnswer } from '../src/delivery/goal-store'
import { openerNamed, resolveGoal } from '../src/delivery/resolve-goal'
import type { Ask, Opener, Resolved } from '../src/delivery/resolve-goal'
import type { ReaderClient } from '../src/reader/api'
import { checkDeliveryListRequest, deliveryListOf } from '../src/reader/delivery-list'
import { DeliveryNear } from '../src/reader/delivery-near'
import type { DeliveryList, DeliveryListRequest, DeliveryRow, DeliveryView, GoalLink } from '../src/reader/delivery-types'
import { deliveryViewOf } from '../src/reader/delivery-view'
import { AS_OF, app, closeApps } from './delivery-app'
import type { MadeLog } from './delivery-fixtures'
import { CORRECTED, LATER_COMMIT, REFUSED, RETRY_PR, SAME_START, SHARED_CHECKOUT, UNKNOWN } from './delivery-fixtures'
import { BILLING, DAY, entry, HOUR, PROJECTS, WEB } from './project-fixtures'

afterEach(closeApps)

const SCOPE = { range: 'all', asOf: AS_OF, timeZone: 'UTC', hiddenSourceLabels: [], filters: [] } as const
const openerOf = ({ openFrom: { runId, goal } }: DeliveryRow): Opener => (goal === null ? { kind: 'run', runId } : openerNamed(goal))

/** What the list shows of a page's answer. */
const shownOf = (view: DeliveryView) => ({
  asked: view.asked,
  status: view.status,
  why: view.why,
  brokenHandoff: view.brokenHandoff,
  next: nextText(view),
  attempts: view.attempts.length,
  openWait: view.totals.openWait,
  tokens: view.totals.tokens,
  costEstimate: view.totals.costEstimate,
})
const answerIn = ({ asked, status, why, brokenHandoff, next, attempts, openWait, tokens, costEstimate }: DeliveryRow) =>
  ({ asked, status, why, brokenHandoff, next, attempts, openWait, tokens, costEstimate })

/* ------------------------------------------------------ over made-up logs -- */

/** The page's own question, over the same wire. */
const pageAsk = (client: ReaderClient): Ask => (links, answers = []) =>
  client.getDeliveryView({ goal: { asked: null, links, records: answers.map((a) => a.record) }, asOf: AS_OF })

async function listed(client: ReaderClient, saved: Saved = NOTHING_SAVED, named?: string): Promise<DeliveryList> {
  const index = await client.getIndexView({ ...SCOPE, brush: null })
  if (!index.ok) throw new Error(JSON.stringify(index.error))
  const project = index.value.projectGalaxies.find((g) => named === undefined || g.project.name === named)?.project.id
  if (project === undefined) throw new Error('No project')
  const reply = await client.getDeliveryList({ ...SCOPE, projectId: project, saved })
  if (!reply.ok) throw new Error(JSON.stringify(reply.error))
  return reply.value
}

async function expectSameAsPages(client: ReaderClient, saved: Saved, named?: string): Promise<DeliveryList> {
  const list = await listed(client, saved, named)
  for (const row of list.rows) {
    const page = await resolveGoal(pageAsk(client), openerOf(row), saved)
    if (!page.ok) throw new Error(JSON.stringify(page.error))
    expect(answerIn(row)).toStrictEqual(shownOf(page.value.view))
  }
  return list
}

const statuses = (list: DeliveryList) => list.rows.map((row) => row.status)
const WORKED: Saved = { links: [], records: [answerFor('5d6e7f8', { kind: 'use', runId: CORRECTED.checker, at: null, result: 'worked', commit: '5d6e7f8' })] }

describe('the list over the made-up logs', () => {
  it('puts the refused work first, and agrees with each page', async () => {
    const { client } = await app([...REFUSED.logs, ...UNKNOWN.logs])
    const list = await expectSameAsPages(client, NOTHING_SAVED)
    expect(statuses(list)).toEqual(['not-shipped', 'unknown'])
    expect(list.rows[0]).toMatchObject({ openFrom: { runId: REFUSED.writer, goal: null }, attempts: 1, runCount: 2, brokenHandoff: { step: 'correction', state: 'broken' } })
    // Nobody measured the second one's usage, and it says so.
    expect(list.rows[1]).toMatchObject({ tokens: { kind: 'unmeasured' }, costEstimate: { kind: 'unmeasured' } })
    expect(list.hasHandoffs).toBe(true)
  })

  it('counts a use the person recorded', async () => {
    const { client } = await app([...REFUSED.logs, ...CORRECTED.logs, ...UNKNOWN.logs])
    expect(statuses(await expectSameAsPages(client, NOTHING_SAVED))).toEqual(['unknown', 'unknown'])
    const list = await expectSameAsPages(client, WORKED)
    expect(statuses(list)).toEqual(['unknown', 'shipped'])
    expect(list.rows[1]).toMatchObject({ attempts: 2, runCount: 4, brokenHandoff: null })
  })

  it('counts a link the person made by hand', async () => {
    const loose: MadeLog = { ...CORRECTED.logs[0], text: CORRECTED.logs[0].text.replaceAll('1a2b3c4..5d6e7f8', 'ad12345..5d6e7f8') }
    const { client } = await app([...REFUSED.logs, loose])
    expect(statuses(await expectSameAsPages(client, NOTHING_SAVED))).toEqual(['not-shipped', 'unknown'])
    const joined = await expectSameAsPages(client, { links: [{ openedFrom: CORRECTED.fixer, link: { kind: 'pull-request', address: RETRY_PR } }], records: [] })
    expect(joined.rows).toHaveLength(1)
    expect(joined.rows[0]).toMatchObject({ status: 'unknown', attempts: 2 })
  })

  it('keeps commits apart that share their first seven digits, in one project and across two', async () => {
    const { client } = await app(SAME_START.logs)
    const other = await expectSameAsPages(client, NOTHING_SAVED, SAME_START.project.other)
    expect(other.rows.map((r) => [r.id, r.status, r.openFrom.runId, r.outOfScope])).toEqual([
      ['abcdeff2', 'unknown', SAME_START.others[0], 0],
      ['abcdeff3', 'unknown', SAME_START.others[1], 0],
    ])
    const refusedIn = await expectSameAsPages(client, NOTHING_SAVED, SAME_START.project.refused)
    expect(refusedIn.rows.map((r) => [r.status, r.openFrom.runId, r.runCount])).toEqual([['not-shipped', SAME_START.refused, 2]])
  })

  it("keeps each project's whole list when a recorded use names a commit another project checked out", async () => {
    const { logs, project, commit, refusal, user } = SHARED_CHECKOUT
    const { client } = await app(logs)
    const saved = { links: [], records: [answerFor(commit, { kind: 'use', runId: user, at: null, result: 'worked', commit })] } satisfies Saved
    for (const [marks, status] of [[NOTHING_SAVED, 'unknown'], [saved, 'shipped']] as const) {
      const maker = await expectSameAsPages(client, marks, project.maker)
      const reviewer = await expectSameAsPages(client, marks, project.reviewer)
      expect(maker.rows.map((r) => [r.id, r.status, r.outOfScope])).toEqual([[commit, status, 0]])
      expect(reviewer.rows.map((r) => [r.id, r.status, r.outOfScope])).toEqual([[refusal, 'not-shipped', 0]])
    }
  })

  it('lists a failed use of a commit made after the one a pull request holds', async () => {
    const { client } = await app(LATER_COMMIT.logs)
    expect(statuses(await expectSameAsPages(client, NOTHING_SAVED))).toEqual(['unknown'])
    const { commit, usedAt } = LATER_COMMIT
    const list = await expectSameAsPages(client, { links: [], records: [answerFor(commit, { kind: 'use', runId: null, at: instant(Date.parse(usedAt)), result: 'failed', commit })] })
    expect(list.rows.map((r) => [r.status, r.openFrom.runId, r.brokenHandoff?.step])).toEqual([['not-shipped', LATER_COMMIT.later, 'use'], ['unknown', LATER_COMMIT.opener, 'review']])
  })

  it('says when no log shows a pull request or a commit', async () => {
    const { client } = await app(UNKNOWN.logs.slice(1))
    expect(await listed(client)).toMatchObject({ rows: [], hasHandoffs: false, runsInScope: 1 })
  })
})

/* --------------------------------------------------------- over the marks -- */

const pr = (n: number): string => `https://github.com/example-org/example-app/pull/${String(n)}`
const T0 = Date.parse('2026-11-01T00:00:00Z')
const at = (hours: number) => instant(T0 + hours * HOUR)
type Marks = readonly DeliveryMark[]
const run = (hours: number, marks: Marks, more: Partial<ScanIndexEntry> = {}): ScanIndexEntry =>
  entry(T0 + hours * HOUR, { delivery: { marks, cut: false, turnEndedAt: null }, ...more })
const opened = (n: number, commit: string | null, hours: number): DeliveryMark => ({ kind: 'opened', at: at(hours), pullRequest: pr(n), commit })
const refused = (n: number, hours: number): DeliveryMark => ({ kind: 'reviewed', at: at(hours), pullRequest: pr(n), answer: 'changes-requested', confirmed: true })

const request = (more: Partial<DeliveryListRequest> = {}): DeliveryListRequest => ({ ...SCOPE, projectId: WEB, saved: NOTHING_SAVED, ...more })
async function listOf(entries: readonly ScanIndexEntry[], more: Partial<DeliveryListRequest> = {}): Promise<DeliveryList> {
  const list = await deliveryListOf(request(more), { entries, projects: PROJECTS, near: new DeliveryNear(entries) })
  if (!list.ok) throw new Error(JSON.stringify(list.error))
  return list.value
}
/** The page's answer, read over every run. */
const fullAsk = (entries: readonly ScanIndexEntry[]): Ask => (links, answers = []) =>
  Promise.resolve(deliveryViewOf({ goal: { asked: null, links, records: answers.map((a) => a.record) }, asOf: AS_OF }, { entries }))

describe('which goals are listed', () => {
  it('lists each pull request of runs that worked on several, and opens it by its address', async () => {
    const entries = [run(0, [opened(1, 'aaaaaa1', 0), opened(2, 'aaaaaa2', 1)]), run(5, [refused(1, 5), refused(2, 5)])]
    const { rows } = await listOf(entries)
    expect(rows.map((r) => [r.status, r.openFrom.goal]).sort()).toEqual([['not-shipped', pr(1)], ['not-shipped', pr(2)]])
  })

  it('lists a goal with one run in the range whole, and says how many are outside', async () => {
    const entries = [run(0, [opened(1, 'aaaaaa1', 0)]), run(12 * 24 - 5, [refused(1, 12 * 24 - 5)])]
    const { rows } = await listOf(entries, { range: '24h' })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ status: 'not-shipped', attempts: 1, runCount: 2, outOfScope: 1, tokens: { value: 2000 } })
    expect((await listOf(entries.slice(0, 1), { range: '24h' })).rows).toEqual([])
  })

  it('follows the source filter and the project', async () => {
    const entries = [run(0, [opened(1, 'aaaaaa1', 0)], { sourceLabel: 'hidden' }), run(1, [opened(2, 'aaaaaa2', 1)]), run(2, [opened(3, 'aaaaaa3', 2)], { projectId: BILLING })]
    const { rows } = await listOf(entries, { hiddenSourceLabels: ['hidden'] })
    expect(rows.map((r) => r.id)).toEqual([`aaaaaa2 ${pr(2)}`])
  })

  it('leaves out a pull request that a run only looked at', async () => {
    expect((await listOf([run(0, [{ kind: 'looked', at: at(0), pullRequest: pr(9), commit: null }])]))).toMatchObject({ rows: [], hasHandoffs: false })
  })

  const committed = (commit: string, hours: number): DeliveryMark => ({ kind: 'committed', at: at(hours), commit })
  const pushed = (from: string, to: string, hours: number): DeliveryMark => ({ kind: 'pushed', at: at(hours), pullRequest: null, from, to })
  const looked = (n: number, hours: number): DeliveryMark => ({ kind: 'looked', at: at(hours), pullRequest: pr(n), commit: null })
  const approved = (n: number, hours: number): DeliveryMark => ({ kind: 'reviewed', at: at(hours), pullRequest: pr(n), answer: 'approved', confirmed: true })
  const LATE = 12 * 24 - 5                                   // inside the last 24 hours
  const REFUSED_ONCE = [run(0, [opened(1, 'aaaaaa1', 0)]), run(1, [refused(1, 1)])]

  it('lists the commits of a run that also looked at a pull request, by their commit', async () => {
    const { rows } = await listOf([run(0, [committed('bbbbbb1', 0), committed('bbbbbb2', 0.1), looked(5, 0.2)])])
    expect(rows.map((r) => [r.status, r.attempts, r.openFrom.goal])).toEqual([['unknown', 1, 'bbbbbb2']])
  })

  it('lists a goal whose fix alone is in the range, when the fixer names no pull request', async () => {
    for (const marks of [[pushed('aaaaaa1', 'aaaaaa2', LATE)], [committed('aaaaaaf', LATE), pushed('aaaaaa1', 'aaaaaa2', LATE), looked(1, LATE + 0.1)]]) {
      const { rows } = await listOf([...REFUSED_ONCE, run(LATE, marks)], { range: '24h' })
      expect(rows.map((r) => [r.id, r.status, r.attempts, r.outOfScope])).toEqual([[`aaaaaa1 aaaaaa2 ${pr(1)}`, 'unknown', 2, 2]])
    }
  })

  it('lists both goals of a run that reviewed one and fixed the other', async () => {
    const { rows } = await listOf([...REFUSED_ONCE, run(LATE - 90, [opened(9, 'ccccccc', LATE - 90)]), run(LATE, [approved(9, LATE), pushed('aaaaaa1', 'aaaaaa2', LATE + 0.1)])], { range: '24h' })
    expect(rows.map((r) => r.id).sort()).toEqual([`aaaaaa1 aaaaaa2 ${pr(1)}`, `ccccccc ${pr(9)}`])
  })

  it('gives one pull request one row, however many commits its runs made', async () => {
    const entries = [run(0, [committed('aaaaaa0', 0), opened(1, 'aaaaaa1', 0.1)]), run(1, [refused(1, 1)]), run(2, [committed('aaaaaae', 2), pushed('aaaaaa1', 'aaaaaa2', 2.1)])]
    expect((await listOf(entries)).rows.map((r) => r.id)).toEqual([`aaaaaa1 aaaaaa2 ${pr(1)}`])
  })

  it('lists genuinely shared work in both projects and counts the whole answer in each', async () => {
    const commit = '123abcd123'
    const entries = [run(0, [committed(commit, 0)]), run(1, [opened(1, commit, 1)], { projectId: BILLING }), run(2, [refused(1, 2)], { projectId: BILLING })]
    for (const [projectId, outside] of [[WEB, 2], [BILLING, 1]] as const) {
      const { rows } = await listOf(entries, { projectId })
      expect(rows.map((r) => [r.id, r.status, r.runCount, r.outOfScope])).toEqual([[`${commit} ${pr(1)}`, 'not-shipped', 3, outside]])
    }
  })

  it("lists a project's own commit, not the refused one of another that starts with the same seven digits", async () => {
    const entries = [run(0, [opened(1, 'abcdeff1', 0)], { projectId: BILLING }), run(1, [refused(1, 1)], { projectId: BILLING }), run(2, [committed('abcdeff2', 2)])]
    expect((await listOf(entries)).rows.map((r) => [r.id, r.status, r.outOfScope])).toEqual([['abcdeff2', 'unknown', 0]])
    expect((await listOf(entries, { projectId: BILLING })).rows.map((r) => [r.id, r.status])).toEqual([[`abcdeff1 ${pr(1)}`, 'not-shipped']])
  })

  it('gives two commits that start with the same seven digits a row each', async () => {
    const { rows } = await listOf([run(0, [committed('abcdeff1', 0)]), run(1, [committed('abcdeff2', 1)])])
    expect(rows.map((r) => r.id)).toEqual(['abcdeff1', 'abcdeff2'])
  })

  it('gives one commit one row, however long each log and record spells it', async () => {
    const entries = [run(0, [committed('abcdeff', 0)]), run(1, [committed('abcdeff1', 1)]), run(2, [])]
    const record = answerFor('abcdeff1234', { kind: 'use', runId: entries[2]?.runId ?? runId('none'), at: null, result: 'worked', commit: 'abcdeff1234' })
    expect((await listOf(entries, { saved: { links: [], records: [record] } })).rows.map((r) => r.status)).toEqual(['shipped'])
  })

  it('brings no other goal for an answer recorded on a commit that starts with the same seven digits', async () => {
    const entries = [run(0, [committed('abcdeff1', 0)], { projectId: BILLING }), run(1, [committed('abcdeff2', 1)], { projectId: BILLING }), run(2, [])]
    const record = answerFor('abcdeff2', { kind: 'use', runId: entries[2]?.runId ?? runId('none'), at: null, result: 'worked', commit: 'abcdeff2' })
    expect((await listOf(entries, { saved: { links: [], records: [record] } })).rows.map((r) => [r.id, r.status])).toEqual([['abcdeff2', 'shipped']])
  })

  it('gives work its own row when a short commit id could be either of two', async () => {
    const entries = [run(0, [opened(1, 'abcdeff', 0)]), run(1, [committed('abcdeff1', 1)]), run(2, [committed('abcdeff2', 2)])]
    for (const order of [entries, [...entries].reverse()]) expect((await listOf(order)).rows.map((r) => r.id).sort()).toEqual([`abcdeff1 ${pr(1)}`, `abcdeff2 ${pr(1)}`])
  })

  it('reads a short commit id by the longer one in the same log', async () => {
    const entries = [run(0, [opened(1, 'abcdeff1', 0)]), run(1, [committed('abcdeff2', 1), committed('abcdeff', 1.1)])]
    expect((await listOf(entries)).rows.map((r) => r.id).sort()).toEqual([`abcdeff1 ${pr(1)}`, 'abcdeff2'])
  })

  it("lists a linked run's own page when its commit went to another pull request", async () => {
    const entries = [run(0, [refused(1, 0)]), run(1, [committed('bbbbbb1', 1), looked(5, 1.1)]), run(2, [opened(2, 'bbbbbb1', 2)])]
    const openedFrom = entries[1]?.runId ?? runId('none')
    const saved: Saved = { links: [{ openedFrom, link: { kind: 'pull-request', address: pr(1) } }], records: [] }
    const page = await resolveGoal(fullAsk(entries), { kind: 'run', runId: openedFrom }, saved)
    expect(page).toMatchObject({ ok: true, value: { view: { status: 'not-shipped', pullRequests: [pr(1), pr(5)] } } })
    expect((await listOf(entries, { saved })).rows.map((r) => [r.status, r.id])).toContainEqual(['not-shipped', `${pr(1)} ${pr(5)}`])
  })

  it('keeps a refusal when a linked run that names no single pull request leads to the same one', async () => {
    const entries = [run(0, [refused(4, 0)]), run(1, [looked(1, 1), committed('ddddddd', 1.1), looked(3, 1.2)])]
    const saved: Saved = { links: [{ openedFrom: entries[1]?.runId ?? runId('none'), link: { kind: 'pull-request', address: pr(4) } }], records: [] }
    for (const order of [entries, [...entries].reverse()]) {
      const { rows } = await listOf(order, { saved })
      expect(rows.map((r) => [r.status, r.id, r.openFrom.runId])).toContainEqual(['not-shipped', pr(4), entries[0]?.runId])
      expect(rows.filter((r) => r.id === pr(4))).toHaveLength(1)
    }
  })

  const LATER = [run(0, [opened(1, 'abcdeff1', 0)]), run(1, [committed('abcdeff1', 1), committed('bbbbbbb2', 1.1)])]
  const failedOn = (commit: string, by: RunId | null = null): Saved =>
    ({ links: [], records: [answerFor(commit, { kind: 'use', runId: by, at: at(2), result: 'failed', commit })] })

  it('lists a failed use of a later commit that the pull request does not hold', async () => {
    for (const order of [LATER, [...LATER].reverse()]) {
      const { rows } = await listOf(order, { saved: failedOn('bbbbbbb2') })
      expect(rows.map((r) => [r.status, r.id])).toEqual([['not-shipped', `abcdeff1 bbbbbbb2 ${pr(1)}`], ['unknown', `abcdeff1 ${pr(1)}`]])
    }
    // With nothing recorded on it, the later commit is a step toward the pull request.
    expect((await listOf(LATER)).rows.map((r) => r.id)).toEqual([`abcdeff1 ${pr(1)}`])
  })

  it('opens an abbreviated recorded result by the full spelling of the local work', async () => {
    const entries = [
      run(0, [opened(1, 'abcdeff1', 0)], { projectId: BILLING }),
      run(1, [refused(1, 1)], { projectId: BILLING }),
      run(1.5, [committed('abcdeff2', 1.5), committed('bbbbbbb2', 1.6), looked(9, 1.7)]),
    ]
    const { rows } = await listOf(entries, { saved: failedOn('abcdeff') })
    expect(rows.map((r) => [r.id, r.status, r.openFrom.goal])).toEqual([
      ['abcdeff2', 'not-shipped', 'abcdeff2'],
      ['bbbbbbb2', 'unknown', 'bbbbbbb2'],
    ])
  })

  it("lists a failed use by its commit when the run's own page is about another pull request", async () => {
    const entries = [run(0, [opened(1, 'abcdeff1', 0)]), run(1, [committed('abcdeff1', 1), committed('bbbbbbb2', 1.1), looked(5, 1.2)])]
    const { rows } = await listOf(entries, { saved: failedOn('bbbbbbb2') })
    expect(rows.map((r) => [r.status, r.id, r.openFrom.goal])).toContainEqual(['not-shipped', 'bbbbbbb2', 'bbbbbbb2'])
  })

  it('keeps each of two answers on one commit, though the first came too early to count', async () => {
    const entries = [run(-1, []), ...LATER]
    const early: Saved = { links: [], records: [answerFor('bbbbbbb2', { kind: 'review', runId: entries[0]?.runId ?? runId('none'), at: at(-1), answer: 'approved' }), ...failedOn('bbbbbbb2').records] }
    for (const saved of [early, { links: [], records: early.records.slice(0, 1) }]) {
      const { rows } = await listOf(entries, { saved })
      expect(rows.map((r) => r.id)).toContain(`abcdeff1 bbbbbbb2 ${pr(1)}`)
    }
  })

  it('shows one refusal once, though the page of a run with a later commit has it too', async () => {
    const { rows } = await listOf([...LATER, run(2, [refused(1, 2)])])
    expect(rows.map((r) => [r.status, r.id])).toEqual([['not-shipped', `abcdeff1 ${pr(1)}`]])
  })

  it('puts refused work before older unknown work, and the longest wait first in each', async () => {
    const { rows } = await listOf([run(-9, [opened(4, 'aaaaaa4', -9)]), run(0, [opened(1, 'aaaaaa1', 0)]), run(1, [refused(1, 1)]), run(9, [opened(2, 'aaaaaa2', 9)]), run(10, [refused(2, 10)]), run(20, [opened(3, 'aaaaaa3', 20)])])
    expect(rows.map((r) => [r.status, r.id.split('/').at(-1)])).toEqual([['not-shipped', '1'], ['not-shipped', '2'], ['unknown', '4'], ['unknown', '3']])
  })

  it('drops a record it cannot read and refuses a bad scope', () => {
    const checked = checkDeliveryListRequest({ ...request(), saved: { links: [{ openedFrom: 7 }], records: 'no' } })
    expect(checked).toMatchObject({ ok: true, value: { saved: NOTHING_SAVED } })
    expect(checkDeliveryListRequest({ ...request(), projectId: 4 })).toMatchObject({ ok: false })
  })
})

function dice(seed: number): (n: number) => number {
  let state = Math.imul(seed, 2654435761) >>> 0
  return (n) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * n)
  }
}

type Commits = (roll: (n: number) => number) => string
const PLAIN: Commits = (roll) => `abcde${String(10 + roll(8))}${roll(3) === 0 ? 'f00d' : ''}`
/** Eight commits, each two of which start with the same seven digits. */
const SHARED_START: Commits = (roll) => `abcde${String(10 + roll(4))}${roll(2) === 0 ? 'f00d' : 'beef'}`
/** The same, with some ids so short that they could be either. */
const EITHER: Commits = (roll) => SHARED_START(roll).slice(0, roll(4) === 0 ? 7 : 11)
const COMMITS = [['commits that differ early', PLAIN], ['commits that share a start', SHARED_START], ['ids that could be either of two', EITHER]] as const

/** Runs with marks drawn from few enough names that they often meet, and records on the same names. */
function made(seed: number, commitOf: Commits): { readonly entries: readonly ScanIndexEntry[]; readonly saved: Saved } {
  const roll = dice(seed)
  const commit = (): string => commitOf(roll)
  const address = (): string => pr(1 + roll(5))
  const entries = Array.from({ length: 3 + roll(7) }, (_, i) => run(i * 3, Array.from({ length: roll(4) }, (_, j): DeliveryMark => {
    const when = at(i * 3 + j / 4)
    switch (roll(7)) {
      case 0: return { kind: 'looked', at: when, pullRequest: roll(2) === 0 ? address() : null, commit: commit() }
      case 1: return { kind: 'committed', at: when, commit: commit() }
      case 2: return { kind: 'pushed', at: when, pullRequest: roll(3) === 0 ? address() : null, from: roll(3) === 0 ? null : commit(), to: commit() }
      case 3: return { kind: 'merged', at: when, pullRequest: address(), confirmed: roll(4) > 0 }
      case 4:
      case 5: return { kind: 'reviewed', at: when, pullRequest: address(), answer: (['approved', 'changes-requested', 'commented'] as const)[roll(3)] ?? 'commented', confirmed: roll(5) > 0 }
      default: return { kind: 'opened', at: when, pullRequest: address(), commit: roll(4) === 0 ? null : commit() }
    }
  }), { endedAt: at(i * 3 + 1), wallDuration: duration(HOUR) }))
  const id = (): RunId => entries[roll(entries.length)]?.runId ?? runId('none')
  return {
    entries,
    saved: {
      links: Array.from({ length: roll(3) }, () => ({ openedFrom: id(), link: roll(2) === 0 ? { kind: 'pull-request' as const, address: address() } : { kind: 'commit' as const, commit: commit() } })),
      records: Array.from({ length: roll(3) }, () => {
        const c = commit()
        return answerFor(c, roll(2) === 0
          ? { kind: 'use', runId: id(), at: null, result: roll(3) === 0 ? 'failed' : 'worked', commit: c }
          : { kind: 'review', runId: id(), at: null, answer: roll(2) === 0 ? 'approved' : 'changes-requested' })
      }),
    },
  }
}

/** 600 histories, and four later ones whose goals the list once left out. `DELIVERY_LIST_SEEDS=2000` runs that many. */
const LAST_SEED = Number(process.env['DELIVERY_LIST_SEEDS'] ?? 600)
const SEEDS = [...new Set([...Array.from({ length: LAST_SEED }, (_, i) => i + 1), 717, 1129, 1810, 1944])]

/** The refusal or failed use that a Not shipped page rests on. */
function restsOn({ attempts, brokenHandoff }: DeliveryView): unknown {
  const last = attempts.at(-1)
  if (brokenHandoff?.step === 'use') return last?.uses.findLast((use) => use.counts.kind === 'yes')
  return last?.reviews.findLast((review) => review.answer === 'changes-requested')
}

/** The recorded answers a page counts: none while it lacks a link. */
const countedIn = ({ view, records, uncounted }: Resolved): readonly SavedAnswer[] =>
  view.gaps.length > 0 ? [] : records.filter((answer) => !uncounted.has(answer))

const namesOf = ({ pullRequests, commits }: DeliveryView): string => [...pullRequests, ...commits].sort().join(' ')

const isSameName = (a: string, b: string): boolean => a === b || (!a.startsWith('https:') && !b.startsWith('https:') && sameCommit(a, b))

describe.each(COMMITS)('over generated marks, %s', (_, commitOf) => {
  it('hands each goal every run that can bear on it', () => {
    for (let seed = 1; seed <= 400; seed += 1) {
      const { entries, saved } = made(seed, commitOf)
      const near = new DeliveryNear(entries)
      const links: GoalLink[][] = [...entries.map((e): GoalLink[] => [{ kind: 'run', runId: e.runId }]), [{ kind: 'pull-request', address: pr(1) }], saved.links.map((l) => l.link)]
      for (const l of links) {
        const goal = { asked: null, links: l, records: saved.records.map((r) => r.record) }
        expect(deliveryViewOf({ goal, asOf: AS_OF }, { entries: near.of(goal) }), `seed ${String(seed)}`).toStrictEqual(deliveryViewOf({ goal, asOf: AS_OF }, { entries }))
      }
    }
  })

  it("keeps both projects' complete lists when one checks out the other's commits", async () => {
    for (const seed of SEEDS) {
      const { entries, saved } = made(seed, commitOf)
      const commits = new Set([
        ...saved.records.map(({ commit }) => commit),
        ...entries.flatMap((entry) => entry.delivery?.marks.flatMap((mark) =>
          mark.kind === 'pushed' ? [mark.from, mark.to] : 'commit' in mark ? [mark.commit] : []) ?? []),
      ])
      const lookups = [...commits].flatMap((commit): DeliveryMark[] =>
        commit === null ? [] : [{ kind: 'looked', at: at(30), pullRequest: null, commit }])
      const review = run(30, [...lookups, refused(90, 31)], { projectId: BILLING })
      const together = [...entries, review]
      const local = await listOf(entries, { saved })
      expect((await listOf(together, { saved })).rows, `seed ${String(seed)} work project`).toStrictEqual(local.rows)
      expect((await listOf(together, { saved, projectId: BILLING })).rows.map((row) => [row.id, row.status, row.outOfScope]),
        `seed ${String(seed)} review project`).toEqual([[pr(90), 'not-shipped', 0]])
    }
  })

  it("lists the goal of each run that made commits alone, as the run's own page has it", async () => {
    let seen = 0
    for (const seed of SEEDS) {
      const { entries } = made(seed, commitOf)
      const { rows } = await listOf(entries)
      for (const e of entries) {
        const page = await resolveGoal(fullAsk(entries), { kind: 'run', runId: e.runId }, NOTHING_SAVED)
        if (!page.ok) throw new Error(JSON.stringify(page.error))
        const { pullRequests, commits } = page.value.view
        if (pullRequests.length > 0 || commits.length === 0) continue
        expect(rows.map((r) => r.id), `seed ${String(seed)} run ${e.runId}`).toContain([...commits].sort().join(' '))
        seen += 1
      }
    }
    expect(seen).toBeGreaterThan(100)
  })

  it('lists every refusal on the page of a run that is part of it or linked by hand, with half the runs filtered out', async () => {
    let seen = 0
    for (const seed of SEEDS) {
      const { entries: all, saved } = made(seed, commitOf)
      const entries = all.map((e, i) => (i % 2 === 0 ? e : { ...e, sourceLabel: 'hidden' }))
      const { rows } = await listOf(entries, { saved, hiddenSourceLabels: ['hidden'] })
      const pages = await Promise.all(rows.map((row) => resolveGoal(fullAsk(entries), openerOf(row), saved)))
      const refusals = pages.flatMap((page) => (page.ok && page.value.view.status === 'not-shipped' ? [page.value.view] : []))
      for (const e of entries.filter((e) => e.sourceLabel !== 'hidden')) {
        const page = await resolveGoal(fullAsk(entries), { kind: 'run', runId: e.runId }, saved)
        if (!page.ok || page.value.view.status !== 'not-shipped') continue
        const { view } = page.value
        // To only look at a pull request brings nothing: its goal has no run in scope.
        const hasPart = view.runs.some((r) => r.runId === e.runId && r.roles.some((role) => role !== 'mention'))
        if (!hasPart && !saved.links.some((link) => link.openedFrom === e.runId)) continue
        expect(refusals.some((r) => namesOf(r) === namesOf(view) || JSON.stringify(restsOn(r)) === JSON.stringify(restsOn(view))), `seed ${String(seed)} run ${e.runId}: ${namesOf(view)}`).toBe(true)
        seen += 1
      }
    }
    expect(seen).toBeGreaterThan(100)
  })

  it('gives each row the answer of the page it opens, and lists every refusal a page shows', async () => {
    const seen = { rows: 0, notShipped: 0, shipped: 0, byAddress: 0, manual: 0 }
    for (const seed of SEEDS) {
      const { entries, saved } = made(seed, commitOf)
      const ask = fullAsk(entries)
      const { rows } = await listOf(entries, { saved })
      expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length)
      const counted = new Set<SavedAnswer>()
      const shown = new Set<SavedAnswer>()
      const refusals: { readonly id: string; readonly on: string }[] = []
      for (const row of rows) {
        const page = await resolveGoal(ask, openerOf(row), saved)
        if (!page.ok) throw new Error(JSON.stringify(page.error))
        expect(answerIn(row), `seed ${String(seed)} ${row.id}`).toStrictEqual(shownOf(page.value.view))
        if (row.status === 'not-shipped') refusals.push({ id: row.id, on: JSON.stringify(restsOn(page.value.view)) })
        for (const answer of countedIn(page.value)) counted.add(answer)
        for (const answer of page.value.records) shown.add(answer)
        seen.rows += 1
        seen.notShipped += Number(row.status === 'not-shipped')
        seen.shipped += Number(row.status === 'shipped')
        seen.byAddress += Number(row.openFrom.goal !== null)
        seen.manual += Number(page.value.links.length + page.value.records.length > 0)
      }
      // The other way: each page that says Not shipped has a row that says so for the same refusal.
      // The pages are those of each run and of each pull request that a run did something to.
      const marks = entries.flatMap((e) => e.delivery?.marks ?? [])
      const openers = new Map<string, Opener>([
        ...entries.map((e): [string, Opener] => [e.runId, { kind: 'run', runId: e.runId }]),
        ...marks.flatMap((m): [string, Opener][] => (m.kind !== 'looked' && m.kind !== 'committed' && m.pullRequest !== null ? [[m.pullRequest, { kind: 'pull-request', address: m.pullRequest }]] : [])),
      ])
      for (const [name, opener] of openers) {
        const page = await resolveGoal(ask, opener, saved)
        if (!page.ok || page.value.view.status !== 'not-shipped') continue
        const id = namesOf(page.value.view)
        const on = JSON.stringify(restsOn(page.value.view))
        expect(refusals.some((r) => r.id === id || r.on === on), `seed ${String(seed)} page of ${name}: ${id} among ${rows.map((r) => `${r.id} ${r.status}`).join('; ')}`).toBe(true)
      }
      // An answer recorded on a commit that a run made has a row, which counts it if its commit's page does.
      for (const answer of saved.records) {
        const { commit } = answer
        if (!marks.some((m) => (m.kind === 'committed' && sameCommit(m.commit, commit)) || (m.kind === 'pushed' && sameCommit(m.to, commit)))) continue
        expect(shown.has(answer), `seed ${String(seed)} answer on ${commit}`).toBe(true)
        const page = await resolveGoal(ask, { kind: 'commit', commit }, saved)
        if (page.ok && countedIn(page.value).includes(answer)) expect(counted.has(answer), `seed ${String(seed)} answer on ${commit}`).toBe(true)
      }
      // An id that could be either of two commits can land in another goal once a link joins them.
      if (commitOf === EITHER) continue
      // Nothing is left out: each pull request and commit that a run worked on has a row that names it,
      // or, for a commit on the way to a pull request, one of the run's others does.
      const named = [...new Set(rows.flatMap((r) => r.id.split(' ')))]
      for (const e of entries) {
        for (const m of e.delivery?.marks ?? []) if (m.kind !== 'looked' && m.kind !== 'committed' && m.pullRequest !== null) expect(named, `seed ${String(seed)}`).toContain(m.pullRequest)
        const own = (e.delivery?.marks ?? []).flatMap((m) => (m.kind === 'pushed' ? [m.pullRequest, m.to] : m.kind === 'committed' ? [m.commit] : m.kind === 'opened' ? [m.pullRequest, m.commit] : [])).filter((k) => k !== null)
        if (own.length > 0) expect(own.some((k) => named.some((name) => isSameName(k, name))), `seed ${String(seed)} run ${e.runId}`).toBe(true)
      }
    }
    // The histories did reach what they are for. Few are used and worked, with nothing against it.
    expect(seen.shipped, JSON.stringify(seen)).toBeGreaterThan(10)
    expect(Math.min(seen.notShipped, seen.byAddress, seen.manual), JSON.stringify(seen)).toBeGreaterThan(100)
  })
})

/* -------------------------------------------------------------- the speed -- */

describe('the reply on 1,000 and 10,000 runs', () => {
  // A year of one project: three in four runs commit, half of those open a pull request, and some are reviewed.
  const team = (count: number): readonly ScanIndexEntry[] => Array.from({ length: count }, (_, i) => {
    const hours = (i / count) * 365 * 24
    const commit = (n: number): string => n.toString(16).padStart(7, '0')
    const marks: DeliveryMark[] = i % 4 === 3
      ? [{ kind: 'reviewed', at: at(hours), pullRequest: pr(i - 1), answer: i % 20 === 3 ? 'changes-requested' : 'approved', confirmed: true }]
      : [{ kind: 'committed', at: at(hours), commit: commit(i) }, ...(i % 4 === 2 ? [opened(i, commit(i), hours)] : [])]
    return run(hours, marks)
  })

  it.each([[1_000, 'all'], [10_000, 'all'], [10_000, '30d']] as const)('counts every goal of %i runs in range %s', async (count, range) => {
    const entries = team(count)
    const inputs = { entries, projects: PROJECTS, near: new DeliveryNear(entries) }
    const asked = request({ range, asOf: instant(T0 + 365 * DAY) })
    const list = await deliveryListOf(asked, inputs)
    const goals = list.ok ? list.value.rows.length : 0
    if (range === 'all') expect(goals).toBe((count * 3) / 4)
    else expect(goals).toBeGreaterThan(500)
    if (process.env['DELIVERY_LIST_TIMES'] === undefined) return
    const times: number[] = []
    for (let i = 0; i < 20; i += 1) {
      const start = performance.now()
      await deliveryListOf(asked, inputs)
      times.push(performance.now() - start)
    }
    times.sort((a, b) => a - b)
    console.log(`${String(count)} runs, ${range}, ${String(goals)} goals: p50 ${(times[9] ?? 0).toFixed(1)} ms, p95 ${(times[18] ?? 0).toFixed(1)} ms`)
  })
})
