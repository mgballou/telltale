// `project-api`: `getProjectView` and `getProjectTrends` through the reader client in the built
// app, timed. It drives the project readout on `#/readouts`, which marks every reply with counts
// and sizes. No screen shows these figures yet: the Project route, drawer and charts are later.
//
//   node scripts/app-check.mjs scan --cold --timeout 300              once, to leave your profile
//   node scripts/app-check.mjs project-api --timeout 120              your logs, from that profile
//   node scripts/app-check.mjs project-api --corpus --timeout 300     the 10,000-run corpus
//   node scripts/app-check.mjs project-api --spec-dataset --timeout 120   the 1,070-run dataset
//
// For the project with the most runs: `getProjectView` over all four ranges, then
// `getProjectTrends` for (30d, day, model), (30d, day, source), (30d, week, model) and
// (all, week, model). Each is called 20 times: the reader's reply time at p50 and p95 (p95 at
// most 30 ms) and the reply's size (under 200 KB for the view, 50 KB for the trends); a miss is
// printed beside its budget, not failed, since the Project screen's own check owns that. Each reply
// is held against the Index's counts for the same range, or against the view's totals. Then a
// hidden source label and the refusals. It prints counts and times only, never an id, title or
// label.

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import type { Mark } from '../app-check-m1/scan.ts'
import { isRecord, marksFrom, num, openReadouts, seedWarmProfile, sleep, str, Stream } from '../app-check-m1/scan.ts'
import { prepareCorpusProfile } from './corpus-check.ts'

const TIMES = 20
const BUDGET_MS = 30
const VIEW_BYTES = 200_000
const TRENDS_BYTES = 50_000

const RANGES = ['24h', '7d', '30d', 'all'] as const
const TRENDS: readonly { readonly range: string; readonly granularity: string; readonly split: string }[] = [
  { range: '30d', granularity: 'day', split: 'model' },
  { range: '30d', granularity: 'day', split: 'source' },
  { range: '30d', granularity: 'week', split: 'model' },
  { range: 'all', granularity: 'week', split: 'model' },
]

function prepare(profile: string, args: readonly string[]): void {
  if (args.includes('--corpus')) prepareCorpusProfile(profile, [])
  else if (args.includes('--spec-dataset')) prepareCorpusProfile(profile, ['--spec-dataset'])
  else seedWarmProfile(profile, ['--warm'])
}

const quantile = (xs: readonly number[], q: number): number => {
  const sorted = [...xs].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0
}

interface Ask {
  readonly call: 'view' | 'trends'
  readonly range?: string
  readonly granularity?: string
  readonly split?: string
  readonly hide?: 'busiest'
  readonly bad?: 'unknown-id' | 'unknown-zone'
  readonly times?: number
}

/** Fills the readout, clicks it and waits for its replies. */
async function ask(ctx: CheckContext, a: Ask): Promise<Mark[]> {
  const times = a.times ?? 1
  const fields = {
    call: a.call,
    range: a.range ?? '30d',
    granularity: a.granularity ?? 'day',
    split: a.split ?? 'model',
    hide: a.hide ?? '',
    bad: a.bad ?? '',
    times: String(times),
  }
  for (const [id, value] of Object.entries(fields)) await ctx.page.getByTestId(`project-${id}`).fill(value)
  const from = (await marksFrom(ctx, 'runs:project-reply', 0)).length
  await ctx.page.getByTestId('project-run').click()
  const deadline = Date.now() + ctx.timeoutSeconds * 1000
  for (;;) {
    const marks = await marksFrom(ctx, 'runs:project-reply', from)
    if (marks.length >= times || marks.some((m) => m.detail['ok'] !== true)) return marks
    if (Date.now() > deadline) throw new Error(`${String(marks.length)} of ${String(times)} ${a.call} replies came`)
    await sleep(100)
  }
}

/** The last reply, after every one of them answered. */
function answered(marks: readonly Mark[]): Readonly<Record<string, unknown>> {
  const failed = marks.find((m) => m.detail['ok'] !== true)
  if (failed !== undefined) throw new Error(`A reply failed: ${JSON.stringify(failed.detail['error'])}`)
  const last = marks.at(-1)
  if (last === undefined) throw new Error('No replies')
  return last.detail
}

const times = (marks: readonly Mark[], key: string): number[] => marks.map((m) => num(m.detail[key]))
const timing = (marks: readonly Mark[]): string => {
  const reader = times(marks, 'elapsed')
  const page = times(marks, 'wallMs')
  return `reader p50 ${quantile(reader, 0.5).toFixed(1)} ms, p95 ${quantile(reader, 0.95).toFixed(1)} ms; page p50 ${quantile(page, 0.5).toFixed(1)} ms, p95 ${quantile(page, 0.95).toFixed(1)} ms`
}

/** What every view reply must hold, whatever the data. */
function viewWrong(d: Readonly<Record<string, unknown>>, range: string): string[] {
  const n = (key: string): number => num(d[key])
  const checks: [string, boolean][] = [
    ['runs in the view against the Index', n('runCount') === n('indexVisible')],
    ['listed runs against the Index', n('runsLength') === n('indexTotal')],
    ['hidden runs listed beside the visible', n('runsLength') - n('hiddenRuns') === n('runCount')],
    ['tokens against the Index rows', d['tokensMatch'] === true],
    ['estimate against the Index rows', d['costMatch'] === true],
    ['active time against the Index rows', d['activeMatch'] === true],
    ['the Index window', d['sameWindow'] === true],
    ['model shares add to 100', n('runCount') === 0 || Math.abs(n('modelShare') - 100) <= 1],
    ['tool shares add to 100', n('categories') === 0 || Math.abs(n('toolShare') - 100) <= 1],
    ['no plan field', d['noPlan'] === true],
    ['30 local days in 30d', range !== '30d' || n('windowDays') === 30],
    ['7 local days in 7d', range !== '7d' || n('windowDays') === 7],
  ]
  return checks.filter(([, ok]) => !ok).map(([what]) => what)
}

/** What every trends reply must hold, whatever the data. */
function trendsWrong(d: Readonly<Record<string, unknown>>, c: (typeof TRENDS)[number]): string[] {
  const n = (key: string): number => num(d[key])
  const checks: [string, boolean][] = [
    ['the view window', d['sameWindow'] === true],
    ['runs against the view', n('sumRuns') === n('viewRuns')],
    ['tokens against the view', n('sumTokens') === n('viewTokens')],
    ['active time against the view', n('sumActive') === n('viewActive')],
    ['each run in one bucket', n('runIds') === n('uniqueRunIds') && n('runIds') === n('viewRuns')],
    ['slices add to the runs', n('sliceRuns') === n('viewRuns')],
    ['every day of a daily window', c.granularity !== 'day' || n('buckets') === n('windowDays')],
    ['30 buckets in 30d by day', !(c.range === '30d' && c.granularity === 'day') || n('buckets') === 30],
    ['a week at most a week past the window', c.granularity !== 'week' || n('buckets') * 7 < n('windowDays') + 14],
  ]
  return checks.filter(([, ok]) => !ok).map(([what]) => what)
}

async function run(ctx: CheckContext): Promise<void> {
  const data = ctx.args.includes('--corpus') ? 'the 10,000-run corpus' : ctx.args.includes('--spec-dataset') ? 'the 1,070-run dataset' : null
  ctx.info('data', data === null ? 'your logs, from the profile the last scan --cold left' : `${data}, written into the profile`)

  await openReadouts(ctx, 'project-readout')
  await ctx.step('the launch scan finishes on the readouts route', async () => {
    await ctx.page.reload()
    await ctx.page.getByTestId('scan-readout').waitFor({ timeout: 30_000 })
    const stream = new Stream(ctx)
    const done = await stream.until('scan-finished', () => stream.of('scan-finished')[0])
    if (done.detail['outcome'] !== 'done') throw new Error(`The launch scan ended ${str(done.detail['outcome'])}`)
    ctx.info('launch scan', `${(num(done.detail['elapsed']) / 1000).toFixed(1)} s`)
  })

  // The numbers go beside their budgets; the Project screen's own check decides pass or fail.
  const misses: string[] = []
  const overBudget = (what: string, p95: number, bytes: number, limit: number): void => {
    if (p95 > BUDGET_MS) misses.push(`${what}: p95 ${p95.toFixed(1)} ms, over ${String(BUDGET_MS)} ms`)
    if (bytes >= limit) misses.push(`${what}: reply ${(bytes / 1000).toFixed(1)} KB, over ${String(limit / 1000)} KB`)
  }
  const slowest = { view: 0, trends: 0 }
  const medians: { view: number[]; trends: number[] } = { view: [], trends: [] }

  for (const range of RANGES) {
    await ctx.step(`getProjectView, largest project, ${range}: ${String(TIMES)} calls`, async () => {
      const marks = await ask(ctx, { call: 'view', range, times: TIMES })
      const d = answered(marks)
      const reader = times(marks, 'elapsed')
      slowest.view = Math.max(slowest.view, quantile(reader, 0.95))
      medians.view.push(quantile(reader, 0.5))
      ctx.info(`view ${range} time`, timing(marks))
      ctx.info(
        `view ${range} reply`,
        `${(num(d['bytes']) / 1000).toFixed(1)} KB; runCount ${String(num(d['runCount']))}, runs ${String(num(d['runsLength']))}, ${String(num(d['families']))} model families, ${String(num(d['categories']))} tool categories`,
      )
      const off = viewWrong(d, range)
      overBudget(`view ${range}`, quantile(reader, 0.95), num(d['bytes']), VIEW_BYTES)
      if (num(d['runCount']) === 0 && range !== '24h') off.push('the range holds no runs')
      if (off.length > 0) throw new Error(off.join('; '))
    })
  }

  for (const c of TRENDS) {
    const what = `(${c.range}, ${c.granularity}, ${c.split})`
    await ctx.step(`getProjectTrends, largest project, ${what}: ${String(TIMES)} calls`, async () => {
      const marks = await ask(ctx, { call: 'trends', range: c.range, granularity: c.granularity, split: c.split, times: TIMES })
      const d = answered(marks)
      const reader = times(marks, 'elapsed')
      slowest.trends = Math.max(slowest.trends, quantile(reader, 0.95))
      medians.trends.push(quantile(reader, 0.5))
      ctx.info(`trends ${what} time`, timing(marks))
      ctx.info(
        `trends ${what} reply`,
        `${(num(d['bytes']) / 1000).toFixed(1)} KB; ${String(num(d['buckets']))} buckets, ${String(num(d['nonEmpty']))} not empty, ${String(num(d['runIds']))} run ids, ${String(num(d['slices']))} slices`,
      )
      const off = trendsWrong(d, c)
      overBudget(`trends ${what}`, quantile(reader, 0.95), num(d['bytes']), TRENDS_BYTES)
      if (off.length > 0) throw new Error(off.join('; '))
    })
  }

  await ctx.step('hiding the busiest label keeps its runs listed and drops them from every sum', async () => {
    const shown = answered(await ask(ctx, { call: 'view' }))
    const hidden = answered(await ask(ctx, { call: 'view', hide: 'busiest' }))
    const off = viewWrong(hidden, '30d')
    if (num(hidden['runsLength']) !== num(shown['runsLength'])) off.push('the hidden runs left the list')
    if (num(hidden['runCount']) >= num(shown['runCount'])) off.push('the count did not drop')
    if (num(hidden['hiddenRuns']) === 0) off.push('no run listed as not visible')
    const trended = answered(await ask(ctx, { call: 'trends', hide: 'busiest' }))
    off.push(...trendsWrong(trended, { range: '30d', granularity: 'day', split: 'model' }))
    if (num(trended['sumRuns']) !== num(hidden['runCount'])) off.push('the trends count a hidden run')
    if (off.length > 0) throw new Error(off.join('; '))
    ctx.info('hidden label', `${String(num(shown['runCount']))} runs to ${String(num(hidden['runCount']))}; ${String(num(hidden['runsLength']))} still listed, ${String(num(hidden['hiddenRuns']))} not visible`)
  })

  await ctx.step('an unknown project and an unknown time zone are refused by both calls', async () => {
    const want = [
      ['unknown-id', 'not-found', 'what', 'project'],
      ['unknown-zone', 'invalid-request', 'field', 'timeZone'],
    ] as const
    for (const call of ['view', 'trends'] as const) {
      for (const [bad, kind, key, value] of want) {
        const [m] = await ask(ctx, { call, bad })
        const error = m?.detail['error']
        if (!isRecord(error) || error['kind'] !== kind || error[key] !== value) throw new Error(`${call} with ${bad} came back ${JSON.stringify(error ?? 'a reply')}`)
      }
    }
    ctx.info('refused', 'unknown project: not-found; unknown time zone: invalid-request (timeZone); each by both calls')
  })

  await ctx.step('summary', () => {
    const worst = (xs: readonly number[]): number => xs.reduce((n, x) => Math.max(n, x), 0)
    ctx.info('view', `p50 at most ${worst(medians.view).toFixed(1)} ms, p95 at most ${slowest.view.toFixed(1)} ms over the four ranges (budget ${String(BUDGET_MS)} ms)`)
    ctx.info('trends', `p50 at most ${worst(medians.trends).toFixed(1)} ms, p95 at most ${slowest.trends.toFixed(1)} ms over the four requests (budget ${String(BUDGET_MS)} ms)`)
    if (misses.length === 0) ctx.info('budgets', 'every call within its time and size budget')
    for (const m of misses) ctx.info('over budget', m)
    return Promise.resolve()
  })

  await ctx.step('screenshot', async () => {
    await ctx.screenshot(data === null ? 'project-api' : 'project-api-fictional')
  })
}

export default defineCheck({
  description:
    'getProjectView over four ranges and getProjectTrends over four requests for the largest project, timed and sized; a hidden label; refusals. --corpus or --spec-dataset uses made-up runs.',
  flags: ['--corpus', '--spec-dataset'],
  prepare,
  run,
})
