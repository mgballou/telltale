// `record-api`: `getRecordView` through the reader client in the built app, timed. It
// drives the record readout on `#/readouts`.
//
//   node scripts/app-check.mjs scan --cold --timeout 300              once, to leave your profile
//   node scripts/app-check.mjs record-api --timeout 300               your logs, from that profile
//   node scripts/app-check.mjs record-api --spec-dataset --timeout 300   the spec dataset corpus
//
// On either profile it opens three runs picked from the index: the median by step count, the
// most steps, and the largest root file (the check stats each file; it reads none). Each is
// opened once cold and 20 times warm. Their counts must equal their index rows; a file over
// 8 MB must send `record-progress` at least every 250 ms and at most ten a second. Then five
// small runs open: each open must drop the runs opened longest ago, never holding more than
// four runs, or more than 512 MB unless one run alone is larger.
//
// With `--spec-dataset` it also opens the dataset's two river runs and matches them against
// `corpus.json`'s `rivers[]`, moves one corpus file aside for `log-file-missing` (the corpus is
// the check's own scratch copy; it never moves a file of yours), and asks for an unknown run.
//
// It prints run ids and numbers only, never a title, path or label.

import { renameSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import type { Mark } from '../app-check-m1/scan.ts'
import { isRecord, marksFrom, mostInASecond, num, openReadouts, seedWarmProfile, sleep, str, Stream } from '../app-check-m1/scan.ts'
import { prepareCorpusProfile } from './corpus-check.ts'
import type { Manifest } from './corpus.ts'
import { MANIFEST } from './corpus.ts'

const WARM = 20
const KEPT = 4
const BYTES_KEPT = 512 * 1024 * 1024
const PROGRESS_BYTES = 8 * 1024 * 1024
/** `record-progress` comes every 250 ms; delivery to the page may lag a little. */
const PROGRESS_GAP_MAX_MS = 350
const UNKNOWN_RUN = 'claude_code:00000000-0000-ffff-8000-00000000ffff'

function prepare(profile: string, args: readonly string[]): void {
  if (args.includes('--spec-dataset')) prepareCorpusProfile(profile, ['--spec-dataset'])
  else seedWarmProfile(profile, ['--warm'])
}

const quantile = (xs: readonly number[], q: number): number => {
  const sorted = [...xs].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0
}

interface Row {
  readonly runId: string
  readonly title: string
  readonly path: string
  readonly projectId: string
  readonly wallMs: number
  readonly figures: Record<string, unknown>
}

function rowsOf(mark: Mark | undefined): Row[] {
  const rows = mark?.detail['rows']
  if (!Array.isArray(rows)) return []
  return rows.filter(isRecord).map((r) => ({
    runId: str(r['runId']),
    title: str(r['title']),
    path: str(r['path']),
    projectId: str(r['projectId']),
    wallMs: num(r['wallMs']),
    figures: { steps: r['steps'], subAgents: r['subAgents'], turns: r['turns'], waits: r['waits'], tokens: r['tokens'], cost: r['cost'] },
  }))
}

/** Clicks `button` and waits for `count` new marks named `name`. */
async function clickFor(ctx: CheckContext, button: string, name: string, count: number): Promise<Mark[]> {
  const from = (await marksFrom(ctx, name, 0)).length
  await ctx.page.getByTestId(button).click()
  const deadline = Date.now() + ctx.timeoutSeconds * 1000
  for (;;) {
    const marks = await marksFrom(ctx, name, from)
    if (marks.length >= count) return marks
    if (Date.now() > deadline) throw new Error(`${String(marks.length)} of ${String(count)} ${name} marks came`)
    await sleep(100)
  }
}

async function open(ctx: CheckContext, runId: string, times: number): Promise<Mark[]> {
  await ctx.page.getByTestId('record-run').fill(runId)
  await ctx.page.getByTestId('record-times').fill(String(times))
  return clickFor(ctx, 'record-open', 'runs:record-reply', times)
}

/** An error's kind and field only: its other text can hold a path of yours. */
const kindOf = (m: Mark | undefined): string => {
  const e = m?.detail['error']
  return isRecord(e) ? `${str(e['kind'])}${typeof e['field'] === 'string' ? ` (${e['field']})` : ''}` : 'no reply'
}

const ok = (m: Mark | undefined, what: string): Record<string, unknown> => {
  if (m?.detail['ok'] !== true) throw new Error(`${what} failed: ${kindOf(m)}`)
  return m.detail
}

/** Opens a run cold, then warm, and checks it against its index row; returns its progress events. */
async function measure(ctx: CheckContext, stream: Stream, label: string, row: Row, size: number | null): Promise<void> {
  await stream.poll()
  const before = stream.events.length
  const [cold] = await open(ctx, row.runId, 1)
  const c = ok(cold, `${label}: the cold open`)
  await stream.poll()
  const progress = stream.of('record-progress', before).filter((e) => e.detail['runId'] === row.runId)
  const warm = await open(ctx, row.runId, WARM)
  for (const m of warm) ok(m, `${label}: a warm open`)
  if (!isDeepStrictEqual(c['figures'], row.figures)) throw new Error(`${label}: the record's counts differ from its index row: ${JSON.stringify(c['figures'])} against ${JSON.stringify(row.figures)}`) // counts only
  const reader = warm.map((m) => num(m.detail['elapsed']))
  const page = warm.map((m) => num(m.detail['wallMs']))
  ctx.info(
    `${label} ${row.runId}`,
    `${String(num(c['subAgentCount']))} sub-agents, ${String(num(c['hourGroups']))} hour groups, ${String(num(c['waits']))} waits, ${String(num(c['idleGaps']))} idle gaps, ${String(num(c['turns']))} turns; ` +
      `${String(num(isRecord(c['figures']) ? c['figures']['steps'] : 0))} steps, first page ${String(num(c['firstPageRows']))} of ${String(num(c['totalRows']))} rows, ${str(c['playbackMode'])}`,
  )
  ctx.info(
    `${label} timing`,
    `root file ${size === null ? '?' : `${(size / 1e6).toFixed(1)} MB`}; reply ${(num(c['bytes']) / 1000).toFixed(0)} KB; ${String(progress.length)} record-progress; ` +
      `cold reader ${num(c['elapsed']).toFixed(0)} ms, page ${num(c['wallMs']).toFixed(0)} ms; warm reader p50 ${quantile(reader, 0.5).toFixed(0)} ms, p95 ${quantile(reader, 0.95).toFixed(0)} ms; page p95 ${quantile(page, 0.95).toFixed(0)} ms`,
  )
  const total = progress.length === 0 ? 0 : num(progress.at(-1)?.detail['bytesTotal'])
  if (progress.length === 0) {
    if (size !== null && size > PROGRESS_BYTES) throw new Error(`${label}: a ${(size / 1e6).toFixed(0)} MB root file sent no record-progress`)
    return
  }
  const gaps = progress.slice(1).map((e, i) => e.at - (progress[i]?.at ?? e.at))
  const done = progress.map((e) => num(e.detail['bytesDone']))
  const rising = done.every((d, i) => i === 0 || d >= (done[i - 1] ?? 0))
  const most = mostInASecond(progress)
  ctx.info(`${label} progress`, `${String(progress.length)} events over ${(total / 1e6).toFixed(1)} MB; widest gap ${Math.max(0, ...gaps).toFixed(0)} ms; at most ${String(most)} in a second; bytesDone rises ${rising ? 'yes' : 'no'}, ends at bytesTotal ${done.at(-1) === total ? 'yes' : 'no'}`)
  if (Math.max(0, ...gaps) > PROGRESS_GAP_MAX_MS) throw new Error(`${label}: record-progress went quiet for ${Math.max(...gaps).toFixed(0)} ms`)
  if (most > 10) throw new Error(`${label}: ${String(most)} record-progress events in one second`)
  if (!rising || done.at(-1) !== total) throw new Error(`${label}: bytesDone did not rise to bytesTotal`)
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
    ctx.info('launch scan', `${(num(done.detail['elapsed']) / 1000).toFixed(1)} s`)
  })

  const rows = await ctx.step('the index lists every run', async () => {
    const [mark] = await clickFor(ctx, 'record-rows', 'runs:record-rows', 1)
    const list = rowsOf(mark)
    if (list.length < 5) throw new Error(`The index lists ${String(list.length)} runs; the check needs five`)
    ctx.info('runs', String(list.length))
    return list
  })

  const sizes = await ctx.step('stat each run root file (no file is read)', async () => {
    const t0 = Date.now()
    const out = new Map<string, number>()
    for (const r of rows) {
      try {
        out.set(r.runId, statSync(r.path).size)
      } catch {
        // A file gone since the scan: it cannot be the largest.
      }
    }
    ctx.info('stat', `${String(out.size)} of ${String(rows.length)} root files in ${((Date.now() - t0) / 1000).toFixed(1)} s`)
    return out
  })

  const bySteps = [...rows].sort((a, b) => num(a.figures['steps']) - num(b.figures['steps']))
  const median = bySteps[Math.floor(bySteps.length / 2)]
  const most = bySteps.at(-1)
  const largest = [...rows].sort((a, b) => (sizes.get(b.runId) ?? 0) - (sizes.get(a.runId) ?? 0))[0]
  if (median === undefined || most === undefined || largest === undefined) throw new Error('No runs to pick')
  const picks: [string, Row][] = [
    ['median by steps', median],
    ['most steps', most],
    ['largest file', largest],
  ]
  const measured = new Map<string, string>()
  for (const [label, row] of picks) {
    const same = measured.get(row.runId)
    if (same !== undefined) {
      // Already open: a second open would be a warm one, so it is not measured again.
      ctx.info(label, `the same run as ${same}`)
      continue
    }
    measured.set(row.runId, label)
    await ctx.step(`open the ${label} run: once cold, ${String(WARM)} times warm`, async () => {
      await measure(ctx, stream, label, row, sizes.get(row.runId) ?? null)
    })
  }

  await ctx.step('each open drops the runs opened longest ago; at most four runs and 512 MB held', async () => {
    // Five more small runs, so the four-run limit is met whatever the picks held.
    const opened = new Set(picks.map(([, r]) => r.runId))
    const extra = bySteps.filter((r) => !opened.has(r.runId) && num(r.figures['steps']) > 0).slice(0, KEPT + 1)
    for (const r of extra) ok((await open(ctx, r.runId, 1))[0], 'an extra open')
    await stream.poll()
    const held = stream.notes.filter((n) => n.detail['kind'] === 'records-held')
    const idsOf = (n: Mark | undefined, key: string): string[] => (Array.isArray(n?.detail[key]) ? n.detail[key].filter((x): x is string => typeof x === 'string') : [])
    let before: string[] = []
    let atFour = false
    for (const n of held) {
      const now = idsOf(n, 'runIds')
      const dropped = idsOf(n, 'dropped')
      const bytes = num(n.detail['bytes'])
      ctx.info('held', `after opening ${str(n.detail['opened'])}: ${String(now.length)} runs, ${(bytes / 1e6).toFixed(1)} MB; dropped ${String(dropped.length)}`)
      if (now.length > KEPT) throw new Error(`The reader held ${String(now.length)} runs`)
      // A run over the cap on its own is still held: the paging calls need it.
      if (bytes > BYTES_KEPT && now.length > 1) throw new Error(`The reader held ${(bytes / 1e6).toFixed(0)} MB in ${String(now.length)} runs`)
      const oldest = before.filter((id) => id !== str(n.detail['opened'])).slice(0, dropped.length)
      if (!isDeepStrictEqual(dropped, oldest)) throw new Error('A drop took a run other than the one opened longest ago')
      if (now.length === KEPT && dropped.length > 0) atFour = true
      before = now
    }
    if (!atFour) throw new Error('No open met the four-run limit')
  })

  if (spec) {
    const manifest: Manifest = JSON.parse(readFileSync(join(ctx.profile, 'corpus', MANIFEST), 'utf8'))
    for (const r of manifest.rivers) {
      await ctx.step(`the ${r.shape} run matches what the generator wrote`, async () => {
        const id = `claude_code:${r.sessionId}`
        const d = ok((await open(ctx, id, 1))[0], r.shape)
        const f = isRecord(d['figures']) ? d['figures'] : {}
        const got = { steps: f['steps'], subAgents: f['subAgents'], turns: f['turns'], waits: f['waits'], wallMs: d['runWallMs'] }
        const want = { steps: r.steps, subAgents: r.subAgents, turns: r.turns, waits: r.waits, wallMs: r.wallMs }
        if (!isDeepStrictEqual(got, want)) throw new Error(`${r.shape}: ${JSON.stringify(got)} against ${JSON.stringify(want)}`)
        ctx.info(r.shape, `${String(r.steps)} steps, ${String(r.subAgents)} sub-agents, ${String(r.turns)} turns, ${String(r.waits)} waits, ${str(d['playbackMode'])}; ${String(num(d['idleGaps']))} idle gaps, ${String(num(d['hourGroups']))} hour groups`)
      })
    }

    await ctx.step('a run whose file is moved aside gives log-file-missing with its index row', async () => {
      const inside = (p: string): boolean => p.toLowerCase().startsWith(join(ctx.profile, 'corpus').toLowerCase())
      const rivers = new Set(manifest.rivers.map((r) => `claude_code:${r.sessionId}`))
      const target = rows.find((r) => r.runId.startsWith('claude_code:') && !rivers.has(r.runId) && inside(r.path))
      if (target === undefined) throw new Error('No corpus run to move aside')
      renameSync(target.path, `${target.path}.aside`)
      try {
        const [m] = await open(ctx, target.runId, 1)
        const error = m?.detail['error']
        if (!isRecord(error) || error['kind'] !== 'log-file-missing' || error['runId'] !== target.runId || !isRecord(error['row']) || error['row']['runId'] !== target.runId) {
          throw new Error(`The moved run came back ${m?.detail['ok'] === true ? 'ok' : kindOf(m)}`)
        }
        const row = error['row']
        const got = {
          title: row['title'],
          projectId: row['projectId'],
          wallMs: num(row['wallDuration']),
          figures: {
            steps: row['stepCount'],
            subAgents: row['subAgentCount'],
            turns: row['turnCount'],
            waits: row['waitCount'],
            tokens: row['tokensTotal'],
            cost: row['costEstimate'],
          },
        }
        const want = { title: target.title, projectId: target.projectId, wallMs: target.wallMs, figures: target.figures }
        if (!isDeepStrictEqual(got, want)) throw new Error('The missing-log response differs from the index row')
        ctx.info('moved aside', `log-file-missing for ${target.runId}, with its index row`)
      } finally {
        renameSync(`${target.path}.aside`, target.path)
      }
    })
  }

  await ctx.step('an unknown run is not-found', async () => {
    const [m] = await open(ctx, UNKNOWN_RUN, 1)
    const error = m?.detail['error']
    if (!isRecord(error) || error['kind'] !== 'not-found') throw new Error(`The unknown run came back ${m?.detail['ok'] === true ? 'ok' : kindOf(m)}`)
    ctx.info('unknown run', 'not-found')
  })

  await ctx.step('screenshot', async () => {
    await ctx.screenshot(spec ? 'record-api-spec' : 'record-api')
  })
}

export default defineCheck({
  description: 'getRecordView through the reader client for three picked runs, timed, against their index rows; progress; the four-run cache; not-found. --spec-dataset adds the river runs and log-file-missing.',
  flags: ['--spec-dataset'],
  prepare,
  run,
})
