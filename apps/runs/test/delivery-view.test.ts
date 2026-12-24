// Did the work ship? The three made-up goals go through the reader as the app runs it: log
// files on disk, the scan, the worker, the bridge and `readerClient`. The rest try to fool the
// rules, over index entries.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { absPath, instant } from 'agent-logs'
import type { DeliveryMark, RunId, ScanIndexEntry } from 'agent-logs'
import { nodeFileAccess } from 'agent-logs/node'
import { afterEach, describe, expect, it } from 'vitest'

import type { ReaderClient } from '../src/reader/api'
import type { Port, ReaderHostServices, SourceFolder } from '../src/reader/bridge'
import { serveBridge } from '../src/reader/bridge'
import { readerClient } from '../src/reader/client'
import type { DeliveryGoal, DeliveryView } from '../src/reader/delivery-types'
import { checkDeliveryViewRequest, deliveryViewOf } from '../src/reader/delivery-view'
import { overTheWire } from '../src/reader/wire'
import { runReaderWorker } from '../src/reader/worker-main'
import { workerTransport } from '../src/reader/worker-transport'
import type { MadeLog } from './delivery-fixtures'
import { CORRECTED, EXPORT_PR, REFUSED, RETRY_PR, UNKNOWN, proposedFix } from './delivery-fixtures'
import { entry, HOUR, priced, unmeasured } from './project-fixtures'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const c of cleanups.splice(0)) c()
})

const AS_OF = instant(Date.parse('2026-11-13T09:00:00Z'))

function services(folders: readonly SourceFolder[]): ReaderHostServices {
  const files = nodeFileAccess()
  let config = new Uint8Array(0)
  let snapshot = new Uint8Array(0)
  return {
    stat: (path) => files.stat(path),
    list: async (path) =>
      Promise.all(
        (await files.list(path)).map(async (e) => {
          const s = await files.stat(absPath(join(path, e.name)))
          return { name: e.name, isDirectory: e.isDirectory, sizeBytes: s?.sizeBytes ?? 0, mtimeMs: s?.mtimeMs ?? 0 }
        }),
      ),
    read: (path, offset, length) => files.readRange(path, offset, length),
    gitCommonDirs: (cwds) => Promise.resolve(cwds.map(() => null)),
    agySummaries: () => Promise.resolve([]),
    readSnapshot: () => Promise.resolve(snapshot),
    writeSnapshot: (bytes) => {
      snapshot = new Uint8Array(bytes)
      return Promise.resolve()
    },
    sources: () => Promise.resolve(folders),
    onSources: () => () => undefined,
    readSourcesConfig: () => Promise.resolve(config),
    writeSourcesConfig: (bytes) => {
      config = new Uint8Array(bytes)
      return Promise.resolve()
    },
    openFolder: () => Promise.resolve(folders),
    closeFolder: () => Promise.resolve(folders),
    sourceDefaults: () => Promise.resolve({ machineName: null, roots: [] }),
  }
}

/** The app's reader over these logs. */
async function app(logs: readonly MadeLog[]) {
  const root = mkdtempSync(join(tmpdir(), 'runs-delivery-'))
  const put = (more: readonly MadeLog[]): void => {
    for (const log of more) {
      const path = join(root, log.runner, log.path)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, log.text)
    }
  }
  mkdirSync(join(root, 'claude'))
  mkdirSync(join(root, 'codex'))
  put(logs)
  const { port1, port2 } = new MessageChannel()
  cleanups.push(() => {
    port1.close()
    port2.close()
    rmSync(root, { recursive: true, force: true })
  })
  const windowSide = port2 as unknown as Port
  serveBridge(windowSide, services([
    { path: join(root, 'claude'), runner: 'claude_code' },
    { path: join(root, 'codex'), runner: 'codex' },
  ]), () => undefined)
  const client: ReaderClient = readerClient(workerTransport(windowSide))
  const service = runReaderWorker(port1)
  port1.start()
  port2.start()
  await service.idle()
  return {
    root,
    client,
    async add(more: readonly MadeLog[]) {
      put(more)
      await client.rescanSources({ sourceIds: null, mode: 'incremental' })
      await service.idle()
    },
    async ask(goal: DeliveryGoal): Promise<DeliveryView> {
      const reply = await client.getDeliveryView({ goal, asOf: AS_OF })
      if (!reply.ok) throw new Error(JSON.stringify(reply.error))
      expect(overTheWire(reply.value)).toStrictEqual(reply.value)
      return reply.value
    },
  }
}

describe('three made-up goals through the reader', () => {
  it('(a) names the review nobody followed up', async () => {
    const a = await app(REFUSED.logs)
    const view = await a.ask(REFUSED.goal)
    expect(view).toMatchObject({
      status: 'not-shipped',
      asked: { kind: 'stated' },
      brokenHandoff: { step: 'correction', state: 'broken', attempt: 1, runId: REFUSED.refuser },
      next: { kind: 'correct' },
      pullRequests: [RETRY_PR],
      commits: ['1a2b3c4'],
      attempts: [{ number: 1, runIds: [REFUSED.writer], commit: '1a2b3c4', turnEnded: { kind: 'measured' }, reviews: [{ answer: 'changes-requested', confirmed: true, source: 'log', separate: true }], uses: [] }],
      merges: [],
      totals: { runCount: 2, retries: { kind: 'measured', value: 0 }, tokens: { kind: 'measured', value: 750 }, costEstimate: { kind: 'priced' }, costPerDelivery: { kind: 'undefined' } },
      gaps: [],
    })
    expect(view.runs.map((r) => [r.runId, r.roles])).toEqual([[REFUSED.writer, ['attempt']], [REFUSED.refuser, ['review']]])
    // The refusal came at 10:00:20 on 10 November.
    expect(view.totals.openWait).toEqual({ kind: 'measured', value: AS_OF - Date.parse('2026-11-10T10:00:20Z') })
    const text = JSON.stringify(view)
    expect(text).not.toContain(a.root)
    expect(text).not.toContain('.jsonl')
  })

  it('(b) ships once a fix and a separate check follow (a)', async () => {
    const a = await app(REFUSED.logs)
    const before = await a.ask(REFUSED.goal)
    await a.add(CORRECTED.logs)

    // The fix joins by the push that starts at the refused commit. Fixed is not shipped.
    const fixed = await a.ask(REFUSED.goal)
    expect(fixed).toMatchObject({ status: 'unknown', brokenHandoff: { step: 'review', state: 'unproven', attempt: 2, runId: CORRECTED.fixer }, totals: { costPerDelivery: { kind: 'undefined' } } })
    // The check's run is linked by its checkout, which alone says nothing about how it went.
    expect(fixed.runs.at(-1)).toMatchObject({ runId: CORRECTED.checker, roles: ['mention'] })

    const after = await a.ask(CORRECTED.goal)
    expect(after).toMatchObject({
      status: 'shipped',
      brokenHandoff: null,
      next: { kind: 'none' },
      commits: ['1a2b3c4', '5d6e7f8'],
      attempts: [
        { number: 1, reviews: [{ answer: 'changes-requested' }] },
        { number: 2, runIds: [CORRECTED.fixer], commit: '5d6e7f8', uses: [{ runId: CORRECTED.checker, result: 'worked', counts: { kind: 'yes' } }] },
      ],
      totals: { runCount: 4, retries: { kind: 'measured', value: 1 }, openWait: { kind: 'measured', value: 0 } },
    })
    // The refused attempt and its review stay in the totals. The fix's Codex log holds no usage, so they are partial.
    expect(after.totals.tokens).toMatchObject({ kind: 'partial', value: 1200, measuredRuns: 3, totalRuns: 4 })
    expect(before.totals.tokens).toMatchObject({ kind: 'measured', value: 750 })
    expect(after.totals.costEstimate).toMatchObject({ kind: 'unpriced', pricedRunCount: 3, totalRunCount: 4 })
    expect(after.totals.costPerDelivery).toEqual({ kind: 'estimated', deliveries: 1, costEstimate: after.totals.costEstimate })
  })

  it('keeps a later refusal from the original reviewer after the fix', async () => {
    const a = await app([...REFUSED.logs, ...CORRECTED.logs])
    const view = await a.ask({
      ...CORRECTED.goal,
      records: [
        ...CORRECTED.goal.records,
        { kind: 'review', runId: REFUSED.refuser, at: instant(Date.parse('2026-11-11T10:00:00Z')), answer: 'changes-requested' },
      ],
    })
    expect(view).toMatchObject({
      status: 'not-shipped',
      attempts: [
        { reviews: [{ source: 'log', answer: 'changes-requested' }] },
        { reviews: [{ source: 'recorded', answer: 'changes-requested' }] },
      ],
    })
  })

  it.each([
    ['an unrelated branch', 'git push origin docs', 'docs', 'aaaaaaa'],
    ['a dry run', 'git push --dry-run', 'retry', '1a2b3c4'],
    ['a dry run with an attached redirection', 'git push --dry-run>/dev/null', 'retry', '1a2b3c4'],
  ])('keeps the refusal after a push for %s', async (_, push, branch, from) => {
    const a = await app([...REFUSED.logs, proposedFix(push, `   ${from}..5d6e7f8  ${branch} -> ${branch}`), CORRECTED.logs[1]])
    const view = await a.ask(CORRECTED.goal)
    expect(view).toMatchObject({ status: 'not-shipped', commits: ['1a2b3c4'], totals: { retries: { value: 0 } } })
  })

  it.each([
    ['git fetch origin && git push origin docs', 'From example.org:example-org/example-app\n   1a2b3c4..5d6e7f8  retry -> origin/retry\nEverything up-to-date'],
    ["bash -c 'git push --dry-run origin retry' && git push origin docs", '   1a2b3c4..5d6e7f8  retry -> retry\nEverything up-to-date'],
  ])('keeps the refusal when push output shares a call with %s', async (command, output) => {
    const a = await app([...REFUSED.logs, proposedFix(command, output), CORRECTED.logs[1]])
    const view = await a.ask(CORRECTED.goal)
    expect(view).toMatchObject({ status: 'not-shipped', commits: ['1a2b3c4'], attempts: [{ number: 1 }], totals: { retries: { value: 0 } } })
  })

  it.each(['worked', 'failed'] as const)('keeps a refusal when the writer records a use that %s', async (result) => {
    const a = await app(REFUSED.logs)
    for (const at of [null, instant(Date.parse('2026-11-10T09:00:05Z')), instant(Date.parse('2026-11-10T09:10:00Z'))]) {
      const view = await a.ask({
        ...REFUSED.goal,
        records: [{ kind: 'use', runId: REFUSED.writer, at, result, commit: '1a2b3c4' }],
      })
      expect(view).toMatchObject({ status: 'not-shipped', gaps: [], totals: { retries: { value: 0 } } })
    }
  })

  it('ignores a failed use by the writer', async () => {
    const a = await app(REFUSED.logs.slice(0, 1))
    const view = await a.ask({
      ...REFUSED.goal,
      records: [{ kind: 'use', runId: REFUSED.writer, at: instant(Date.parse('2026-11-10T09:10:00Z')), result: 'failed', commit: '1a2b3c4' }],
    })
    expect(view).toMatchObject({ status: 'unknown', attempts: [{ uses: [{ counts: { kind: 'no' } }] }] })
  })

  it('(c) keeps missing usage and a missing link unknown', async () => {
    const a = await app(UNKNOWN.logs)
    const merged = await a.ask(UNKNOWN.goal)
    expect(merged).toMatchObject({
      status: 'unknown',
      asked: { kind: 'from-run', text: 'Add a CSV export.', runId: UNKNOWN.unmetered },
      brokenHandoff: { step: 'use', state: 'unproven', attempt: 1 },
      merges: [{ pullRequest: EXPORT_PR, confirmed: true }],
      totals: { tokens: { kind: 'unmeasured', why: 'no token usage in log' }, costEstimate: { kind: 'unmeasured' }, costPerDelivery: { kind: 'undefined' } },
    })
    // The other run asked for the same thing on a branch of the same name.
    expect(merged.runs.map((r) => r.runId)).toEqual([UNKNOWN.unmetered])

    const unlinked = await a.ask(UNKNOWN.unlinkedGoal)
    expect(unlinked).toMatchObject({
      status: 'unknown',
      brokenHandoff: { step: 'attempt', state: 'unproven', attempt: null },
      next: { kind: 'link' },
      attempts: [],
      runs: [{ runId: UNKNOWN.unlinked, roles: ['mention'] }],
      totals: { runCount: 0, retries: { kind: 'unmeasured' }, elapsed: { kind: 'unmeasured' }, tokens: { kind: 'unmeasured' }, costEstimate: { kind: 'unmeasured' } },
    })
  })

  it('refuses a bad request and an unknown run', async () => {
    const { client } = await app([])
    const goal = { asked: null, links: [], records: [] }
    expect(await client.getDeliveryView({ asOf: AS_OF, goal: { ...goal, links: [{ kind: 'pull-request', address: 'retry' }] } })).toMatchObject({ ok: false, error: { kind: 'invalid-request', field: 'goal.links[0].address' } })
    expect(await client.getDeliveryView({ asOf: AS_OF, goal: UNKNOWN.goal })).toMatchObject({ ok: false, error: { kind: 'not-found', what: 'run', id: UNKNOWN.unmetered } })
  })
})

/* ------------------------------------------------------- fooling the rules -- */

const T0 = Date.parse('2026-11-10T09:00:00Z')
const at = (hours: number): ReturnType<typeof instant> => instant(T0 + hours * HOUR)
const P1 = 'https://github.com/acme/tools/pull/1'
const P2 = 'https://github.com/acme/tools/pull/2'

const run = (hours: number, marks: readonly DeliveryMark[], more: Partial<ScanIndexEntry> = {}): ScanIndexEntry =>
  entry(T0 + hours * HOUR, { tokensBySession: [[{ model: 'made-up', tokens: { inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 } }]], delivery: { marks, cut: false, turnEndedAt: null }, ...more })
const opened = (hours: number, pullRequest = P1, commit: string | null = 'aaaaaa1'): DeliveryMark => ({ kind: 'opened', at: at(hours), pullRequest, commit })
const pushed = (hours: number, from: string, to: string, pullRequest: string | null = null): DeliveryMark => ({ kind: 'pushed', at: at(hours), from, to, pullRequest })
const reviewed = (hours: number, answer: 'approved' | 'changes-requested' | 'commented', confirmed = true): DeliveryMark => ({ kind: 'reviewed', at: at(hours), pullRequest: P1, answer, confirmed })
const worked = (runId: RunId | null, hours: number | null = null, commit: string | null = null): DeliveryGoal['records'][number] => ({ kind: 'use', runId, at: hours === null ? null : at(hours), result: 'worked', commit })

function ask(entries: readonly ScanIndexEntry[], records: DeliveryGoal['records'] = [], links: DeliveryGoal['links'] = [{ kind: 'pull-request', address: P1 }]): DeliveryView {
  const checked = checkDeliveryViewRequest({ goal: { asked: 'Made up', links, records }, asOf: at(100) })
  if (!checked.ok) throw new Error(JSON.stringify(checked.error))
  const view = deliveryViewOf(checked.value, { entries })
  if (!view.ok) throw new Error(JSON.stringify(view.error))
  return view.value
}

describe('what does not ship', () => {
  it('a merge and an approval with no use', () => {
    const view = ask([run(0, [opened(0)]), run(1, [reviewed(1, 'approved'), { kind: 'merged', at: at(2), pullRequest: P1, confirmed: true }])])
    expect(view).toMatchObject({ status: 'unknown', brokenHandoff: { step: 'use', state: 'unproven' }, next: { kind: 'use' } })
  })

  it('a refused attempt someone used anyway', () => {
    expect(ask([run(0, [opened(0)]), run(1, [reviewed(1, 'changes-requested')])], [worked(null, 2)]).status).toBe('not-shipped')
  })

  it('a refusal its own maker overrules, or an approval nobody saw sent', () => {
    expect(ask([run(0, [opened(0), reviewed(2, 'approved')]), run(1, [reviewed(1, 'changes-requested')])], [worked(null, 3)]).status).toBe('not-shipped')
    expect(ask([run(0, [opened(0)]), run(1, [reviewed(1, 'changes-requested'), reviewed(2, 'approved', false)])], [worked(null, 3)]).status).toBe('not-shipped')
    expect(ask([run(0, [opened(0)]), run(1, [reviewed(1, 'changes-requested'), reviewed(2, 'approved')])], [worked(null, 3)]).status).toBe('shipped')
  })

  it('a refusal the log does not show as sent', () => {
    expect(ask([run(0, [opened(0)]), run(1, [reviewed(1, 'changes-requested', false)])], [worked(null, 2)])).toMatchObject({ status: 'unknown', brokenHandoff: { step: 'review' } })
  })

  it('a check by the run that made it, of another commit, or of the attempt before', () => {
    const maker = run(0, [opened(0)])
    expect(ask([maker], [worked(maker.runId, 1)])).toMatchObject({ status: 'unknown', brokenHandoff: { step: 'use', state: 'unproven' } })
    expect(ask([maker], [worked(null, 1, 'bbbbbb2')]).status).toBe('unknown')
    expect(ask([maker], [worked(null, 1, 'aaaaaa1')]).status).toBe('shipped')
    const later = run(2, [pushed(2, 'aaaaaa1', 'bbbbbb2')])
    expect(ask([maker, later], [worked(null, 1)])).toMatchObject({ status: 'unknown', attempts: [{ uses: [{ result: 'worked' }] }, { number: 2, uses: [] }] })
  })

  it('keeps work after a maker’s failed use in the same attempt', () => {
    const maker = run(0, [opened(0), pushed(2, 'aaaaaa1', 'bbbbbb2')])
    const failed = { ...worked(maker.runId, 1, 'aaaaaa1'), result: 'failed' } as const
    expect(ask([maker], [failed, worked(null, 3, 'bbbbbb2')])).toMatchObject({
      status: 'shipped',
      attempts: [{ number: 1, commit: 'bbbbbb2' }],
      totals: { retries: { value: 0 } },
    })
  })

  it('ignores an untimed use by a maker whose attempt was recorded with a time', () => {
    const maker = entry(0).runId
    const reviewer = run(2, [reviewed(2, 'changes-requested')])
    const view = ask([reviewer], [
      worked(maker),
      { kind: 'attempt', runId: maker, at: at(1) },
    ])
    expect(view).toMatchObject({ status: 'not-shipped', gaps: [] })
  })

  it('does not count a future fixer’s use as a separate check', () => {
    const maker = run(0, [opened(0)])
    const fixer = run(1, [pushed(2, 'aaaaaa1', 'bbbbbb2')])
    const view = ask([maker, fixer], [worked(fixer.runId, null, 'aaaaaa1')])
    expect(view).toMatchObject({ status: 'unknown', attempts: [{ uses: [{ counts: { kind: 'no' } }] }, { uses: [] }] })
  })

  it('a result that failed when used, until a later attempt', () => {
    const failed = { kind: 'use', runId: null, at: at(1), result: 'failed', commit: null } as const
    expect(ask([run(0, [opened(0)])], [failed])).toMatchObject({ status: 'not-shipped', brokenHandoff: { step: 'use', state: 'broken' }, next: { kind: 'correct' } })
    expect(ask([run(0, [opened(0)]), run(2, [pushed(2, 'aaaaaa1', 'bbbbbb2')])], [failed, worked(null, 3)])).toMatchObject({ status: 'shipped', totals: { retries: { value: 1 } } })
  })

  it('anything with a recorded run that cannot be placed', () => {
    const gone = entry(0).runId
    const view = ask([run(0, [opened(0)])], [worked(gone), worked(null, 1)])
    expect(view).toMatchObject({ status: 'unknown', next: { kind: 'link' }, totals: { runCount: 2, tokens: { kind: 'partial', measuredRuns: 1, totalRuns: 2 } } })
    expect(view.gaps).toHaveLength(1)
    expect(view.runs).toContainEqual(expect.objectContaining({ runId: gone, found: { kind: 'missing', why: 'The run is not in the index' } }))
  })

  it('a use older than the first attempt', () => {
    expect(ask([run(1, [opened(1)])], [worked(null, 0)])).toMatchObject({ status: 'unknown', gaps: ['A recorded use is older than the first attempt'], totals: { retries: { value: 0 } } })
  })
})

describe('what joins a goal', () => {
  it('nothing but an address, a commit or a record: alike titles stay apart', () => {
    const mine = run(0, [opened(0)])
    const other = run(1, [opened(1, P2, 'ccccccc')])
    expect(ask([mine, other]).runs.map((r) => r.runId)).toEqual([mine.runId])
  })

  it('a chain of commits, whatever order the runs come in', () => {
    const chain = [run(4, [pushed(4, 'bbbbbb2', 'ccccccc')]), run(2, [pushed(2, 'aaaaaa1', 'bbbbbb2')]), run(0, [opened(0)])]
    expect(ask(chain)).toMatchObject({ commits: ['aaaaaa1', 'bbbbbb2', 'ccccccc'], totals: { runCount: 3, retries: { value: 2 } } })
  })

  it('a run that worked on two pull requests says neither', () => {
    const both = run(0, [opened(0), opened(1, P2, 'ccccccc')])
    expect(ask([both], [], [{ kind: 'run', runId: both.runId }])).toMatchObject({ status: 'unknown', attempts: [], gaps: [expect.stringContaining(P2)] })
    expect(ask([both], [], [{ kind: 'run', runId: both.runId }, { kind: 'pull-request', address: P1 }])).toMatchObject({ gaps: [], attempts: [{ number: 1 }], runs: [{ servesOtherGoals: true }] })
  })

  it('runs the user recorded, with no mark in any log', () => {
    const [maker, reviewer, user] = [run(0, []), run(1, []), run(2, [])]
    const records: DeliveryGoal['records'] = [
      { kind: 'attempt', runId: maker.runId, at: null },
      { kind: 'review', runId: reviewer.runId, at: null, answer: 'approved' },
      worked(user.runId),
    ]
    expect(ask([maker, reviewer, user], records, [])).toMatchObject({ status: 'shipped', attempts: [{ runIds: [maker.runId], reviews: [{ source: 'recorded' }], uses: [{ runId: user.runId }] }] })
  })
})

describe('attempts and totals', () => {
  it('counts one run once, and its fix after a review as a retry', () => {
    const maker = run(0, [opened(0), pushed(2, 'aaaaaa1', 'bbbbbb2', P1)])
    const view = ask([maker, run(1, [reviewed(1, 'changes-requested')])], [worked(null, 3)])
    expect(view).toMatchObject({ status: 'shipped', totals: { runCount: 2, retries: { value: 1 }, tokens: { kind: 'measured', value: 2000 }, costEstimate: priced(2) } })
  })

  it('does not take a second run that only opens the pull request for a retry', () => {
    const view = ask([run(0, [{ kind: 'committed', at: at(0), commit: 'aaaaaa1' }]), run(1, [opened(1)])])
    expect(view).toMatchObject({ attempts: [{ number: 1, runIds: [expect.any(String), expect.any(String)] }], totals: { retries: { value: 0 } } })
  })

  it('does not count a forked copy of a log as a second attempt', () => {
    expect(ask([run(0, [opened(0)]), run(0, [opened(0)])])).toMatchObject({ attempts: [{ number: 1 }], totals: { runCount: 1 } })
  })

  it('keeps an attempt no log shows as a run with no figure', () => {
    const view = ask([run(1, [reviewed(1, 'changes-requested')])])
    expect(view).toMatchObject({ status: 'not-shipped', attempts: [{ runIds: [], turnEnded: { kind: 'unmeasured' } }], totals: { tokens: { kind: 'partial', value: 1000, measuredRuns: 1, totalRuns: 2 } } })
  })

  it('never adds an unmeasured run as zero', () => {
    const view = ask([run(0, [opened(0)]), unmeasured(at(1), { delivery: { marks: [reviewed(1, 'approved')], cut: false, turnEndedAt: null } })])
    expect(view.totals).toMatchObject({ tokens: { kind: 'partial', value: 1000, measuredRuns: 1, totalRuns: 2, why: 'no token usage in log' }, costEstimate: { kind: 'unpriced', pricedRunCount: 1, totalRunCount: 2 } })
  })

  it('says unknown when a run has more marks than the index keeps', () => {
    expect(ask([run(0, [opened(0)], { delivery: { marks: [opened(0)], cut: true, turnEndedAt: null } })], [worked(null, 1)]).status).toBe('unknown')
  })
})
