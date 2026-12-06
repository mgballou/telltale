// `steps-api`: `getRecordSteps` and `getStepDetail` through the reader client in the
// built app, timed. It drives the record readout on `#/readouts`.
//
//   node scripts/app-check.mjs scan --cold --timeout 300                once, to leave your profile
//   node scripts/app-check.mjs steps-api --timeout 300                  your logs, from that profile
//   node scripts/app-check.mjs steps-api --spec-dataset --timeout 300   the spec dataset corpus
//
// It opens the run with the most steps and pages it whole at `limit` 1,000; the rows across the
// pages must equal its index row's steps plus waits. It pages that run's first hour and its main
// stream alone. It asks `getStepDetail` for ten steps spread through the run while it is open,
// then again after four other runs have opened, which drops it from the four the reader keeps.
// It sends `limit` 0 and 5,001, and a step of another run, which the reader must refuse.
//
// With `--spec-dataset` it also makes a cursor, appends a line to that run's root file (the
// corpus is the check's own copy in the profile; it never writes a file of yours), rescans, and
// asks with the old cursor, which must be `stale-cursor`. Then it cuts the file back.
//
// It prints run ids, counts, kinds, times and sizes only: never a summary, command or output.

import { appendFileSync, statSync, truncateSync } from 'node:fs'

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import type { Mark } from '../app-check-m1/scan.ts'
import { isRecord, marksFrom, num, openReadouts, seedWarmProfile, sleep, str, Stream } from '../app-check-m1/scan.ts'
import { prepareCorpusProfile } from './corpus-check.ts'

const LIMIT = 1000
const DETAILS = 10
const KEPT = 4

function prepare(profile: string, args: readonly string[]): void {
  if (args.includes('--spec-dataset')) prepareCorpusProfile(profile, ['--spec-dataset'])
  else seedWarmProfile(profile, ['--warm'])
}

interface Row {
  readonly runId: string
  readonly path: string
  readonly steps: number
  readonly waits: number
}

/** Clicks `button` and waits until the marks named `name` made since then satisfy `done`. */
async function clickUntil(ctx: CheckContext, button: string, name: string, done: (marks: Mark[]) => boolean): Promise<Mark[]> {
  const from = (await marksFrom(ctx, name, 0)).length
  await ctx.page.getByTestId(button).click()
  const deadline = Date.now() + ctx.timeoutSeconds * 1000
  for (;;) {
    const marks = await marksFrom(ctx, name, from)
    if (done(marks)) return marks
    if (Date.now() > deadline) throw new Error(`${String(marks.length)} ${name} marks came, not enough`)
    await sleep(100)
  }
}

const fill = async (ctx: CheckContext, field: string, value: string): Promise<void> => {
  await ctx.page.getByTestId(field).fill(value)
}

const errorOf = (m: Mark | undefined): string => {
  const e = m?.detail['error']
  return isRecord(e) ? [e['kind'], e['field'], e['what']].filter((x) => typeof x === 'string').join(' ') : 'none'
}

async function openRun(ctx: CheckContext, id: string): Promise<Mark> {
  await fill(ctx, 'record-run', id)
  await fill(ctx, 'record-times', '1')
  const [m] = await clickUntil(ctx, 'record-open', 'runs:record-reply', (ms) => ms.length >= 1)
  if (m?.detail['ok'] !== true) throw new Error(`Opening ${id} failed: ${errorOf(m)}`)
  return m
}

/** Pages the open run for `scope`; returns its page marks. */
async function page(ctx: CheckContext, id: string, scope: string): Promise<Mark[]> {
  await fill(ctx, 'record-run', id)
  await fill(ctx, 'record-limit', String(LIMIT))
  await fill(ctx, 'record-scope', scope)
  const marks = await clickUntil(ctx, 'record-steps', 'runs:record-steps-page', (ms) => ms.some((m) => m.detail['ok'] !== true || m.detail['last'] === true))
  const bad = marks.find((m) => m.detail['ok'] !== true)
  if (bad !== undefined) throw new Error(`Paging ${scope} failed: ${errorOf(bad)}`)
  return marks
}

function pagesLine(marks: readonly Mark[]): { rows: number; steps: number; waits: number; line: string; worstPer1000: number } {
  const sum = (k: string): number => marks.reduce((n, m) => n + num(m.detail[k]), 0)
  const per1000 = marks.map((m) => (num(m.detail['elapsed']) * 1000) / Math.max(1, num(m.detail['rows'])))
  const worstPer1000 = Math.max(0, ...per1000)
  const slowest = Math.max(0, ...marks.map((m) => num(m.detail['elapsed'])))
  const biggest = Math.max(0, ...marks.map((m) => num(m.detail['bytes'])))
  return {
    rows: sum('rows'),
    steps: sum('steps'),
    waits: sum('waits'),
    worstPer1000,
    line: `${String(marks.length)} pages, ${String(sum('rows'))} rows (${String(sum('steps'))} steps, ${String(sum('waits'))} waits); slowest page ${slowest.toFixed(0)} ms, worst ${worstPer1000.toFixed(1)} ms per 1,000 rows; largest page ${(biggest / 1000).toFixed(0)} KB`,
  }
}

async function details(ctx: CheckContext, id: string, label: string): Promise<void> {
  await fill(ctx, 'record-run', id)
  await fill(ctx, 'record-times', String(DETAILS))
  const marks = await clickUntil(ctx, 'record-detail', 'runs:record-detail', (ms) => ms.length >= DETAILS)
  const bad = marks.find((m) => m.detail['ok'] !== true)
  if (bad !== undefined) throw new Error(`${label}: a step detail failed: ${errorOf(bad)}`)
  for (const m of marks) {
    ctx.info(`${label} ${String(num(m.detail['i']))}`, `${str(m.detail['category'])}; reader ${num(m.detail['elapsed']).toFixed(0)} ms, page ${num(m.detail['wallMs']).toFixed(0)} ms; ${(num(m.detail['bytes']) / 1000).toFixed(1)} KB; output ${String(num(m.detail['outputChars']))} chars, diff ${String(num(m.detail['diffChars']))}`)
  }
  const slowest = Math.max(...marks.map((m) => num(m.detail['elapsed'])))
  const biggest = Math.max(...marks.map((m) => num(m.detail['bytes'])))
  ctx.info(`${label}`, `slowest ${slowest.toFixed(0)} ms; largest ${(biggest / 1000).toFixed(1)} KB`)
  if (biggest > 512 * 1024 + 4096) throw new Error(`${label}: a detail of ${(biggest / 1000).toFixed(0)} KB is over 512 KB`)
}

async function run(ctx: CheckContext): Promise<void> {
  const spec = ctx.args.includes('--spec-dataset')
  ctx.info('data', spec ? 'the spec dataset corpus, written into the profile' : 'your logs, from the profile the last scan --cold left')
  const stream = new Stream(ctx)

  await openReadouts(ctx, 'record-readout')
  await ctx.step('the launch scan finishes on the readouts route', async () => {
    await ctx.page.reload()
    await ctx.page.getByTestId('scan-readout').waitFor({ timeout: 30_000 })
    const done = await stream.until('scan-finished', () => stream.of('scan-finished')[0])
    if (done.detail['outcome'] !== 'done') throw new Error(`The launch scan ended ${str(done.detail['outcome'])}`)
  })

  const rows = await ctx.step('the index lists every run', async () => {
    const [mark] = await clickUntil(ctx, 'record-rows', 'runs:record-rows', (ms) => ms.length >= 1)
    const list = mark?.detail['rows']
    if (!Array.isArray(list)) throw new Error('No rows')
    return list.filter(isRecord).map((r): Row => ({ runId: str(r['runId']), path: str(r['path']), steps: num(r['steps']), waits: num(r['waits']) }))
  })
  const bySteps = [...rows].sort((a, b) => b.steps - a.steps)
  const most = bySteps[0]
  if (most === undefined) throw new Error('No runs')
  const others = bySteps.filter((r) => r.runId !== most.runId && r.steps > 0).slice(-KEPT)
  if (others.length < KEPT) throw new Error(`The check needs ${String(KEPT)} other runs with steps`)

  await ctx.step(`open the run with the most steps (${most.runId})`, async () => {
    const m = await openRun(ctx, most.runId)
    ctx.info('open', `${String(most.steps)} steps, ${String(most.waits)} waits; cold reader ${num(m.detail['elapsed']).toFixed(0)} ms`)
  })

  await ctx.step(`page it whole at limit ${String(LIMIT)}: rows equal steps plus waits`, async () => {
    const marks = await page(ctx, most.runId, 'whole')
    for (const m of marks) {
      ctx.info(`page ${String(num(m.detail['i']))}`, `${String(num(m.detail['rows']))} rows (${String(num(m.detail['steps']))} steps, ${String(num(m.detail['waits']))} waits); reader ${num(m.detail['elapsed']).toFixed(0)} ms, page ${num(m.detail['wallMs']).toFixed(0)} ms; ${(num(m.detail['bytes']) / 1000).toFixed(0)} KB`)
    }
    const all = pagesLine(marks)
    ctx.info('whole', all.line)
    if (all.rows !== most.steps + most.waits || all.steps !== most.steps || all.waits !== most.waits) {
      throw new Error(`The pages hold ${String(all.steps)} steps and ${String(all.waits)} waits; the index row says ${String(most.steps)} and ${String(most.waits)}`)
    }
  })

  for (const scope of ['hour', 'main']) {
    await ctx.step(`page its ${scope === 'hour' ? 'first hour' : 'main stream alone'}`, async () => {
      const all = pagesLine(await page(ctx, most.runId, scope))
      ctx.info(scope, all.line)
    })
  }

  // The steps "detail" asks for come from the whole paging; page it whole again to set them.
  await page(ctx, most.runId, 'whole')
  await ctx.step(`getStepDetail for ${String(DETAILS)} steps while the run is open`, async () => {
    await details(ctx, most.runId, 'open')
  })

  await ctx.step(`open ${String(KEPT)} other runs, so the reader drops it`, async () => {
    for (const r of others) await openRun(ctx, r.runId)
    await stream.poll()
    const last = stream.notes.filter((n) => n.detail['kind'] === 'records-held').at(-1)
    const ids = Array.isArray(last?.detail['runIds']) ? last.detail['runIds'] : []
    if (ids.includes(most.runId)) throw new Error('The run is still held')
    ctx.info('held', `${String(ids.length)} runs, the paged run not among them`)
  })

  await ctx.step(`getStepDetail for the same ${String(DETAILS)} steps, read again from the file`, async () => {
    await details(ctx, most.runId, 'read again')
  })

  await ctx.step('limit 0 and 5,001 are invalid; a step of another run is not-found', async () => {
    const small = others[0]
    if (small === undefined) throw new Error('no other run')
    await fill(ctx, 'record-run', small.runId)
    await fill(ctx, 'record-other', others[1]?.runId ?? small.runId)
    const marks = await clickUntil(ctx, 'record-refusals', 'runs:record-refused', (ms) => ms.length >= 3)
    const want = ['invalid-request limit', 'invalid-request limit', 'not-found step']
    const got = marks.map(errorOf)
    for (const [i, m] of marks.entries()) ctx.info('refused', `${str(m.detail['what'])}: ${got[i] ?? ''}`)
    if (got.join('|') !== want.join('|')) throw new Error(`The refusals came back ${got.join(', ')}`)
  })

  if (spec) {
    await ctx.step('a cursor made before the run file changed is stale-cursor', async () => {
      const target = [...bySteps].reverse().find((r) => r.runId.startsWith('claude_code:') && r.steps + r.waits > 1)
      if (target === undefined) throw new Error('No corpus Claude Code run with two rows')
      if (!target.path.toLowerCase().includes('\\corpus\\') && !target.path.includes('/corpus/')) throw new Error('The run is not in the check corpus')
      await openRun(ctx, target.runId)
      await fill(ctx, 'record-run', target.runId)
      await clickUntil(ctx, 'record-keep-cursor', 'runs:record-cursor', (ms) => ms.length >= 1)
      const size = statSync(target.path).size
      appendFileSync(target.path, '{"type":"summary","summary":"appended by steps-api"}\n')
      try {
        await stream.poll()
        const before = stream.events.length
        await ctx.page.getByTestId('rescan').click()
        await stream.until('the rescan', () => stream.of('scan-finished', before)[0])
        const [m] = await clickUntil(ctx, 'record-old-cursor', 'runs:record-refused', (ms) => ms.length >= 1)
        if (errorOf(m) !== 'stale-cursor') throw new Error(`The old cursor came back ${m?.detail['ok'] === true ? 'ok' : errorOf(m)}`)
        ctx.info('old cursor', 'stale-cursor')
      } finally {
        truncateSync(target.path, size)
      }
    })
  }

  await ctx.step('screenshot', async () => {
    await ctx.screenshot(spec ? 'steps-api-spec' : 'steps-api')
  })
}

export default defineCheck({
  description: 'getRecordSteps and getStepDetail through the reader client on the run with the most steps, timed; refusals. --spec-dataset adds stale-cursor.',
  flags: ['--spec-dataset'],
  prepare,
  run,
})
