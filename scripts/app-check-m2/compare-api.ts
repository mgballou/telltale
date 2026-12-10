// `compare-api`: `getCompareView` through the reader client in the built app, timed. It drives
// the compare readout on `#/readouts`, which marks every reply with counts and sizes.
//
//   node scripts/app-check.mjs scan --cold --timeout 300              once, to leave your profile
//   node scripts/app-check.mjs compare-api --timeout 120              your logs, from that profile
//   node scripts/app-check.mjs compare-api --corpus --timeout 300     the 10,000-run corpus
//   node scripts/app-check.mjs compare-api --spec-dataset --timeout 120   the 1,070-run dataset
//
// For all projects and for the largest one, two 7-day windows: the reader's reply time at p50
// and p95 over 20 calls (p95 at most 80 ms), the reply's size (under 300 KB), the runs in each
// period against the Index's own rows, the baseline filled as the week just before, and no log
// path. Then two 30-day windows, whose size has no budget; a hidden source label; and three
// requests the reader must refuse. It prints counts only, never a project, title or label.

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import type { Mark } from '../app-check-m1/scan.ts'
import { isRecord, marksFrom, num, openReadouts, seedWarmProfile, sleep, str, Stream } from '../app-check-m1/scan.ts'
import { prepareCorpusProfile } from './corpus-check.ts'

const TIMES = 20
const BUDGET_MS = 80
const BUDGET_BYTES = 300_000
const METRICS = 'runs, tokens, active, costEstimate, waitedOnYou'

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
  readonly scope?: 'all' | 'largest'
  readonly days?: number
  readonly hide?: 'busiest'
  readonly bad?: 'unknown-scope' | 'backwards' | 'too-long'
  readonly times?: number
}

/** Fills the readout, clicks it and waits for its replies. */
async function ask(ctx: CheckContext, a: Ask): Promise<Mark[]> {
  const times = a.times ?? 1
  const fields = { scope: a.scope ?? 'all', days: String(a.days ?? 7), hide: a.hide ?? '', bad: a.bad ?? '', times: String(times) }
  for (const [id, value] of Object.entries(fields)) await ctx.page.getByTestId(`compare-${id}`).fill(value)
  const from = (await marksFrom(ctx, 'runs:compare-reply', 0)).length
  await ctx.page.getByTestId('compare-run').click()
  const deadline = Date.now() + ctx.timeoutSeconds * 1000
  for (;;) {
    const marks = await marksFrom(ctx, 'runs:compare-reply', from)
    if (marks.length >= times) return marks
    if (Date.now() > deadline) throw new Error(`${String(marks.length)} of ${String(times)} getCompareView replies came`)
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

const list = (v: unknown): string => (Array.isArray(v) ? v.map(str).join(', ') : '')

/** What every reply must hold, whatever the data. */
function wrongWith(d: Readonly<Record<string, unknown>>, days: number): string[] {
  const n = (key: string): number => num(d[key])
  const checks: [string, boolean][] = [
    ['period A rows against the Index', n('periodARuns') === n('indexARuns')],
    ['period B rows against the Index', n('periodBRuns') === n('indexBRuns')],
    ['summary A against its rows', n('summaryARuns') === n('periodARuns')],
    ['summary B against its rows', n('summaryBRuns') === n('periodBRuns')],
    ['the window under study holds runs', n('periodBRuns') > 0],
    [`both periods are ${String(days)} days`, n('daysA') === days && n('daysB') === days],
    ['the baseline ends where the window starts', d['adjacent'] === true],
    ['a sparkline point a day', n('sparkDays') === 2 * days],
    ['the five metrics', list(d['metrics']) === METRICS],
    ['no log path', d['logPath'] === false],
  ]
  return checks.filter(([, ok]) => !ok).map(([what]) => what)
}

const figures = (d: Readonly<Record<string, unknown>>): string =>
  `${(num(d['bytes']) / 1000).toFixed(1)} KB; period A ${String(num(d['periodARuns']))} runs, period B ${String(num(d['periodBRuns']))}; ` +
  `${String(num(d['projects']))} projects; ${String(num(d['changesMeasured']))} of 5 changes measured; ${String(num(d['families']))} model families, ${String(num(d['toolCategories']))} tool categories in B`

async function run(ctx: CheckContext): Promise<void> {
  const data = ctx.args.includes('--corpus') ? 'the 10,000-run corpus' : ctx.args.includes('--spec-dataset') ? 'the 1,070-run dataset' : null
  ctx.info('data', data === null ? 'your logs, from the profile the last scan --cold left' : `${data}, written into the profile`)

  await openReadouts(ctx, 'compare-readout')
  await ctx.step('the launch scan finishes on the readouts route', async () => {
    await ctx.page.reload()
    await ctx.page.getByTestId('scan-readout').waitFor({ timeout: 30_000 })
    const stream = new Stream(ctx)
    const done = await stream.until('scan-finished', () => stream.of('scan-finished')[0])
    if (done.detail['outcome'] !== 'done') throw new Error(`The launch scan ended ${str(done.detail['outcome'])}`)
    ctx.info('launch scan', `${(num(done.detail['elapsed']) / 1000).toFixed(1)} s`)
  })

  for (const [scope, what] of [['all', 'all projects'], ['largest', 'largest project']] as const) {
    await ctx.step(`getCompareView, ${what}, two 7-day windows: ${String(TIMES)} calls`, async () => {
      const marks = await ask(ctx, { scope, times: TIMES })
      const d = answered(marks)
      const reader = marks.map((m) => num(m.detail['elapsed']))
      const page = marks.map((m) => num(m.detail['wallMs']))
      ctx.info(
        `${what} time`,
        `reader p50 ${quantile(reader, 0.5).toFixed(0)} ms, p95 ${quantile(reader, 0.95).toFixed(0)} ms; page p50 ${quantile(page, 0.5).toFixed(0)} ms, p95 ${quantile(page, 0.95).toFixed(0)} ms`,
      )
      ctx.info(`${what} reply`, `${figures(d)}; metrics ${list(d['metrics'])}`)
      const off = wrongWith(d, 7)
      if ((d['scopeProject'] === true) !== (scope === 'largest')) off.push('scopeProject')
      if (quantile(reader, 0.95) > BUDGET_MS) off.push(`p95 over ${String(BUDGET_MS)} ms`)
      if (num(d['bytes']) >= BUDGET_BYTES) off.push(`reply of ${String(num(d['bytes']))} bytes, over 300 KB`)
      if (off.length > 0) throw new Error(off.join('; '))
    })
  }

  await ctx.step('two 30-day windows of all projects', async () => {
    const marks = await ask(ctx, { days: 30, times: TIMES })
    const d = answered(marks)
    const reader = marks.map((m) => num(m.detail['elapsed']))
    ctx.info('30-day windows', `reader p95 ${quantile(reader, 0.95).toFixed(0)} ms; ${figures(d)}`)
    const off = wrongWith(d, 30)
    if (quantile(reader, 0.95) > BUDGET_MS) off.push(`p95 over ${String(BUDGET_MS)} ms`)
    if (off.length > 0) throw new Error(off.join('; '))
  })

  await ctx.step('hiding the busiest label drops its runs from both periods', async () => {
    const shown = answered(await ask(ctx, {}))
    const hidden = answered(await ask(ctx, { hide: 'busiest' }))
    const off = wrongWith(hidden, 7).filter((w) => w !== 'the window under study holds runs')
    if (num(hidden['periodBRuns']) >= num(shown['periodBRuns'])) off.push('period B did not drop')
    if (off.length > 0) throw new Error(off.join('; '))
    ctx.info('hidden label', `period A ${String(num(shown['periodARuns']))} to ${String(num(hidden['periodARuns']))}, period B ${String(num(shown['periodBRuns']))} to ${String(num(hidden['periodBRuns']))}`)
  })

  await ctx.step('an unknown project, a backwards period and one over a year are refused', async () => {
    const want = [
      ['unknown-scope', 'not-found', 'what', 'project'],
      ['backwards', 'invalid-request', 'field', 'periodA'],
      ['too-long', 'invalid-request', 'field', 'periodB'],
    ] as const
    for (const [bad, kind, key, value] of want) {
      const [m] = await ask(ctx, { bad })
      const error = m?.detail['error']
      if (!isRecord(error) || error['kind'] !== kind || error[key] !== value) throw new Error(`${bad} came back ${JSON.stringify(error ?? 'a view')}`)
    }
    ctx.info('refused', 'unknown project: not-found; backwards: invalid-request (periodA); 400 days: invalid-request (periodB)')
  })

  await ctx.step('screenshot', async () => {
    await ctx.screenshot(data === null ? 'compare-api' : 'compare-api-fictional')
  })
}

export default defineCheck({
  description: 'getCompareView through the reader client for all projects and the largest, timed and sized; a hidden label; three refusals. --corpus or --spec-dataset uses made-up runs.',
  flags: ['--corpus', '--spec-dataset'],
  prepare,
  run,
})
