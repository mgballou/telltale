/// <reference lib="dom" />
// `record-perf`: the record page measured in the built app.
//
//   node scripts/app-check.mjs record-perf --timeout 300                  your logs
//   node scripts/app-check.mjs record-perf --spec-dataset --timeout 300   the fictional corpus
//   ... --profile                     also lists where the time goes in the first play at 8×,
//                                     the one that pages rows in (its frame times run slower)
//
// Opens the largest transcript and a median run from Ctrl+K, times the reply and the first full
// frame and counts progress reports; on the run with the most steps times zoom, pan, play at 8×
// and a hover sweep; times paging and step detail; then opens the four largest runs in a row and
// reads the memory held. Every number prints first; the check then fails naming each budget missed.

import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import type { Mark } from '../app-check-m1/scan.ts'
import { isRecord, marksFrom, num, sleep, Stream } from '../app-check-m1/scan.ts'
import { gpuInfo } from './canvas-bench.ts'
import { pickRange } from './index.ts'
import type { FrameTiming, IndexedRun, RiverState } from './record-ui.ts'
import { corpusRun, indexRows, isSpec, medianBySteps, most, openRiver, page, percentile, prepareRecord, quiet, riverFrameOf, stateWhen, timed, timingText } from './record-ui.ts'

/** Frames per second a phase must average, whatever its p95. */
const MIN_FPS = 60

const BUDGET = { largestReplyMs: 2000, medianReplyMs: 100, frameP95Ms: 17, stepsP95Ms: 100, detailP95Ms: 100, memoryBytes: 1e9 } as const

const mb = (bytes: number): string => `${(bytes / 1e6).toFixed(1)} MB`
const sizeOf = (run: IndexedRun): number => {
  try {
    return statSync(run.path).size
  } catch {
    return 0
  }
}

/** The frame budgets a phase misses: the p95 gap and the average rate are both gates. */
export function frameMisses(name: string, t: Pick<FrameTiming, 'fps' | 'p95'>): string[] {
  const misses: string[] = []
  if (!(t.p95 <= BUDGET.frameP95Ms)) misses.push(`${name} frame p95 ${t.p95.toFixed(1)} ms (budget ${String(BUDGET.frameP95Ms)})`)
  // Judged at the 0.1 fps the report prints, so 59.9999 reads and gates as 60.0.
  if (!(Number(t.fps.toFixed(1)) >= MIN_FPS)) misses.push(`${name} averaged ${t.fps.toFixed(1)} fps (budget ${String(MIN_FPS)})`)
  return misses
}

/** A pause is not completion: playback must stop at the axis end. */
export function playbackReachedEnd(state: Pick<RiverState, 'playing' | 'playheadU'>): boolean {
  return !state.playing && state.playheadU !== null && state.playheadU >= 1
}

/**
 * `run` and every run of its shape: the same first 60 title characters (the palette query), steps
 * and sub-agents. The palette lists only a few runs per query, so for a title many runs share it
 * lists some of them; any of them stands for `run`.
 */
export function lookalikes(rows: readonly IndexedRun[], run: IndexedRun): IndexedRun[] {
  const same = (r: IndexedRun): boolean => r.title.slice(0, 60) === run.title.slice(0, 60) && r.steps === run.steps && r.subAgents === run.subAgents
  return [run, ...rows.filter((r) => r.runId !== run.runId && same(r))]
}

/**
 * Opens a run through the palette, as a person does: types the title and presses Enter on the
 * first of `candidates` it lists. Null when the palette lists none of them.
 */
async function fromPalette(ctx: CheckContext, run: IndexedRun, candidates: readonly IndexedRun[] = [run]): Promise<{ readonly at: number; readonly run: IndexedRun } | null> {
  await ctx.page.evaluate("window.location.hash = '#/'")
  await ctx.page.getByTestId('app-shell').waitFor()
  // The palette searches the range picked, and an old run is outside the last 30 days.
  await pickRange(ctx, 'All')
  await sleep(300)
  await ctx.page.keyboard.press('Control+k')
  const input = ctx.page.getByTestId('search-palette-input')
  await input.waitFor({ timeout: 10_000 })
  await input.fill(run.title.slice(0, 60))
  const items = ctx.page.locator('[data-testid="search-palette-item"][data-kind="run"]')
  const deadline = Date.now() + 5000
  let opened: IndexedRun | undefined
  while (opened === undefined && Date.now() < deadline) {
    const ids = await items.evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset['runId'] ?? ''))
    opened = candidates.find((c) => ids.includes(c.runId))
    if (opened === undefined) await sleep(100)
  }
  if (opened === undefined) {
    const listed = await items.count()
    const typed = (await input.inputValue()).length
    ctx.info('palette', `${String(listed)} runs listed for a ${String(typed)}-character title query, and not this one`)
    await ctx.page.keyboard.press('Escape')
    return null
  }
  await ctx.page.locator(`[data-testid="search-palette-item"][data-run-id="${opened.runId}"]`).hover()
  const at = num(await ctx.page.evaluate('performance.now()'))
  await ctx.page.keyboard.press('Enter')
  return { at, run: opened }
}

/** How a run was opened: through the palette as a person does, or by its address after the palette did not list it. */
export type OpenRoute = 'palette' | 'address'

/**
 * The reader's successful `getRecordView` reply for `runId` after `openedAt`, from the
 * `runs:record-call` marks. A failed reply is not an answer, and a page mark is not a reply.
 */
export function readerReply(marks: readonly Mark[], runId: string, openedAt: number): { readonly at: number; readonly readerMs: number | null } | null {
  const reply = marks.find((m) => m.detail['call'] === 'getRecordView' && m.detail['runId'] === runId && m.detail['ok'] === true && m.at >= openedAt)
  if (reply === undefined) return null
  const readerMs = reply.detail['readerMs']
  return { at: reply.at, readerMs: typeof readerMs === 'number' ? readerMs : null }
}

/**
 * The budgets an open misses. Only a run opened from Ctrl+K has an Enter-to-reply time. When the
 * palette did not list the run, the address fallback is a miss, not a sample.
 */
export function openMisses(sample: {
  readonly label: string
  readonly route: OpenRoute
  readonly replyMs: number | null
  readonly frameMs: number
  readonly replyBudget: number
  readonly frameBudget?: number | undefined
}): string[] {
  const { route, replyMs, frameMs, replyBudget, frameBudget } = sample
  if (route === 'address') return [`${sample.label} was not listed by Ctrl+K, so no Enter-to-reply time was measured (it opened by its address)`]
  const label = sample.label
  const misses: string[] = []
  if (replyMs === null) misses.push(`${label} had no successful reader reply after Enter`)
  else if (!(replyMs < replyBudget)) misses.push(`${label} reply ${replyMs.toFixed(0)} ms (budget ${String(replyBudget)})`)
  if (frameBudget !== undefined && !(frameMs < frameBudget)) misses.push(`${label} first full frame ${frameMs.toFixed(0)} ms (budget ${String(frameBudget)})`)
  return misses
}

async function open(ctx: CheckContext, label: string, wanted: IndexedRun, candidates: readonly IndexedRun[], budget: number, misses: string[], frameBudget?: number): Promise<void> {
  const progressFrom = (await marksFrom(ctx, 'runs:record-progress', 0)).length
  const fromMenu = await fromPalette(ctx, wanted, candidates)
  const run = fromMenu?.run ?? wanted
  const route: OpenRoute = fromMenu === null ? 'address' : 'palette'
  const how = route === 'address' ? 'by its address (its title did not list it in Ctrl+K)' : 'from Ctrl+K'
  const t0 =
    fromMenu?.at ?? num(await ctx.page.evaluate(`(() => { const t = performance.now(); window.location.hash = ${JSON.stringify(`#/run/${encodeURIComponent(run.runId)}`)}; return t })()`))
  const frame = await riverFrameOf(ctx, run.runId, t0)
  const reply = readerReply(await marksFrom(ctx, 'runs:record-call', 0), run.runId, t0)
  const progress = (await marksFrom(ctx, 'runs:record-progress', progressFrom)).filter((m) => m.detail['runId'] === run.runId)
  const replyMs = reply === null ? null : reply.at - t0
  const readerMs = reply?.readerMs == null ? 'not marked' : `${reply.readerMs.toFixed(0)} ms`
  const frameMs = frame.at - t0
  const last = progress.at(-1)
  ctx.info(`${label} open`, `${how}: ${mb(sizeOf(run))} root file, ${String(run.steps)} steps, ${String(run.subAgents)} sub-agents; reply ${replyMs === null ? 'not marked' : `${replyMs.toFixed(0)} ms`} after ${route === 'palette' ? 'Enter' : 'navigation'} (target < ${String(budget)} ms; reader ${readerMs}); first full frame ${frameMs.toFixed(0)} ms${frameBudget === undefined ? '' : ` (target < ${String(frameBudget)} ms)`}`)
  ctx.info(
    `${label} progress`,
    progress.length === 0 ? 'no record-progress (a small run)' : `${String(progress.length)} reports shown, first at ${((progress[0]?.at ?? 0) - t0).toFixed(0)} ms, last at ${((last?.at ?? 0) - t0).toFixed(0)} ms with ${mb(num(last?.detail['bytesDone']))} of ${mb(num(last?.detail['bytesTotal']))} read`,
  )
  if (route === 'palette') ctx.timing(`${label}: Enter to reply`, Math.round(replyMs ?? Number.NaN))
  misses.push(...openMisses({ label, route, replyMs, frameMs, replyBudget: budget, frameBudget }))
}

/** Runs `act` under the CPU profiler and prints the functions with the most time of their own. */
async function profiled(ctx: CheckContext, act: () => Promise<void>): Promise<void> {
  const cdp = await ctx.page.context().newCDPSession(ctx.page)
  await cdp.send('Profiler.enable')
  await cdp.send('Profiler.start')
  await act()
  const { profile } = await cdp.send('Profiler.stop')
  const own = new Map<number, number>()
  for (const [i, id] of (profile.samples ?? []).entries()) own.set(id, (own.get(id) ?? 0) + (profile.timeDeltas?.[i] ?? 0))
  const top = profile.nodes
    .map((n) => ({ name: `${n.callFrame.functionName || '(anonymous)'} ${n.callFrame.url.split('/').pop() ?? ''}:${String(n.callFrame.lineNumber + 1)}:${String(n.callFrame.columnNumber + 1)}`, ms: (own.get(n.id) ?? 0) / 1000 }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 12)
  for (const t of top) ctx.info('profile', `${t.ms.toFixed(0)} ms own: ${t.name}`)
}

/**
 * The summed `usedSize` of the workers' `Runtime.getHeapUsage` replies. A reply that is an error,
 * omits a numeric `usedSize` or is not a record leaves the heap unknown (null), never 0.
 */
export function heapUsed(responses: readonly (Record<string, unknown> | null)[]): number | null {
  if (responses.length === 0) return null
  let used = 0
  for (const response of responses) {
    const result = response?.['result']
    const size = isRecord(result) ? result['usedSize'] : undefined
    if (response === null || response['error'] !== undefined || typeof size !== 'number') return null
    used += size
  }
  return used
}

/** The memory budget a heap reading misses; no reading is a miss. */
export function heapMisses(heap: number | null, budget: number): string[] {
  if (heap === null) return [`reader worker heap unavailable; cannot check the ${(budget / 1e6).toLocaleString('en-US')} MB target`]
  return !(heap < budget) ? [`reader worker heap ${mb(heap)} (budget ${(budget / 1e6).toLocaleString('en-US')} MB)`] : []
}

// Match FIRST_PAGE_STEPS in apps/runs/src/reader/record-view.ts.
const FIRST_PAGE_STEPS = 1000

const API_CALLS = ['getRecordSteps', 'getStepDetail'] as const

/** Snapshot before opening the measured run, so replies from earlier visits are out of scope. */
export async function startApiSample(ctx: CheckContext): Promise<{ at: number; replyNumber: number }> {
  return ctx.page.evaluate(`({
    at: performance.now(),
    replyNumber: performance.getEntriesByName('runs:record-call', 'mark').at(-1)?.detail.n ?? 0,
  })`)
}

/** Read pending requests and replies together so one cannot settle between the two reads. */
export async function collectApiReplies(
  ctx: CheckContext,
  runId: string,
  start: Awaited<ReturnType<typeof startApiSample>>,
  timeoutMs: number,
): Promise<{ replies: Record<string, unknown>[]; misses: string[] }> {
  const deadline = performance.now() + timeoutMs
  for (;;) {
    const sample: { replies: Record<string, unknown>[]; pending: string[]; lostReplies: boolean } = await ctx.page.evaluate(`(() => {
      const { at, replyNumber, runId, apiCalls } = ${JSON.stringify({ ...start, runId, apiCalls: API_CALLS })}
      const matches = (d) => d.runId === runId && apiCalls.includes(d.call)
      const replies = performance.getEntriesByName('runs:record-call', 'mark')
        .map((e) => e.detail).filter((d) => d.n > replyNumber)
      const pending = performance.getEntriesByType('mark')
        .filter((e) => e.name.startsWith('runs:record-pending:') && e.startTime >= at && matches(e.detail))
        .map((e) => e.detail.call)
      return {
        replies: replies.filter((d) => d.startedAt >= at && matches(d)),
        pending,
        lostReplies: replies.length > 0 && replies[0].n !== replyNumber + 1,
      }
    })()`)
    if (sample.pending.length === 0 || performance.now() >= deadline) {
      const misses = sample.lostReplies ? ['paging and step-detail measurement incomplete: reply marks were dropped'] : []
      for (const call of API_CALLS) {
        const count = sample.pending.filter((name) => name === call).length
        if (count > 0) misses.push(`${call} measurement timed out after ${String(timeoutMs)} ms (${String(count)} outstanding)`)
      }
      return { replies: sample.replies, misses }
    }
    await sleep(Math.min(50, Math.max(0, deadline - performance.now())))
  }
}

/** Time valid successful replies only. Fail on failed replies, missing timings or missing required calls. */
export function apiMisses(
  got: readonly Record<string, unknown>[],
  budgets: { readonly getRecordSteps: number; readonly getStepDetail: number },
  steps: number,
): { readonly lines: readonly (readonly [string, string])[]; readonly misses: string[] } {
  const lines: [string, string][] = []
  const misses: string[] = []
  for (const call of API_CALLS) {
    const budget = budgets[call]
    const ofCall = got.filter((c) => c['call'] === call)
    const successes = ofCall.filter((c) => c['ok'] === true)
    const times = successes.map((c) => c['ms']).filter((ms): ms is number => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0)
    if (call === 'getRecordSteps' && ofCall.length === 0 && steps <= FIRST_PAGE_STEPS) {
      lines.push([call, 'no call: the first page held every row'])
      continue
    }
    const failed = ofCall.length - successes.length
    if (successes.length === 0) {
      const reason = `no successful reply (${String(failed)} failed)`
      lines.push([call, reason])
      misses.push(`${call} had ${reason}`)
      continue
    }
    if (failed > 0) misses.push(`${call} had ${String(failed)} failed ${failed === 1 ? 'reply' : 'replies'}`)
    const missing = successes.length - times.length
    if (missing > 0) misses.push(`${call} had ${String(missing)} successful ${missing === 1 ? 'reply' : 'replies'} without a valid duration`)
    if (times.length === 0) {
      lines.push([call, `${String(successes.length)} successful, ${String(failed)} failed, no valid durations`])
      continue
    }
    const p95 = percentile(times, 0.95)
    lines.push([call, `${String(successes.length)} successful, ${String(failed)} failed, ${missing === 0 ? '' : `${String(missing)} without a valid duration, `}p95 ${p95.toFixed(1)} ms, slowest ${Math.max(...times).toFixed(1)} ms (budget ${String(budget)} ms)`])
    if (p95 > budget) misses.push(`${call} p95 ${p95.toFixed(0)} ms (budget ${String(budget)})`)
  }
  return { lines, misses }
}

/** The reader worker's V8 heap, and the largest working set held by the app processes. */
async function memory(ctx: CheckContext): Promise<{ readonly processes: number; readonly heap: number | null }> {
  const script = `$all = Get-CimInstance Win32_Process; $ids = @(${String(ctx.pid)}); do { $n = $ids.Count; $ids += $all | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId } } while ($ids.Count -gt $n); ($all | Where-Object { $ids -contains $_.ProcessId } | Measure-Object -Property PrivatePageCount -Maximum).Maximum`
  const processes = Number(execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8' }).trim())
  const workers = ctx.page.workers()
  const workerUrls = new Set(workers.map((worker) => worker.url()))
  let heap: number | null = null
  const browser = ctx.page.context().browser()
  if (browser !== null && workerUrls.size > 0) {
    const cdp = await browser.newBrowserCDPSession()
    try {
      const { targetInfos } = await cdp.send('Target.getTargets')
      const targets = targetInfos.filter((target) => (target.type === 'worker' || target.type === 'shared_worker') && workerUrls.has(target.url))
      const responses: (Record<string, unknown> | null)[] = []
      for (const [index, target] of targets.entries()) {
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: false })
        try {
          const messageId = index + 1
          const response = await new Promise<Record<string, unknown> | null>((resolve, reject) => {
            const timer = setTimeout(() => {
              cdp.off('Target.receivedMessageFromTarget', onMessage)
              reject(new Error('Reader worker heap query timed out'))
            }, 3000)
            const onMessage = (event: { readonly sessionId: string; readonly message: string }): void => {
              if (event.sessionId !== sessionId) return
              let response: unknown
              try {
                response = JSON.parse(event.message)
              } catch {
                return
              }
              if (!isRecord(response) || response['id'] !== messageId) return
              clearTimeout(timer)
              cdp.off('Target.receivedMessageFromTarget', onMessage)
              resolve(response)
            }
            cdp.on('Target.receivedMessageFromTarget', onMessage)
            void cdp.send('Target.sendMessageToTarget', {
              sessionId,
              message: JSON.stringify({ id: messageId, method: 'Runtime.getHeapUsage' }),
            }).catch((error: unknown) => {
              clearTimeout(timer)
              cdp.off('Target.receivedMessageFromTarget', onMessage)
              reject(error)
            })
          })
          responses.push(response)
        } finally {
          await cdp.send('Target.detachFromTarget', { sessionId })
        }
      }
      heap = heapUsed(responses)
    } finally {
      await cdp.detach()
    }
  }
  return { processes, heap }
}

async function run(ctx: CheckContext): Promise<void> {
  const rows = await indexRows(ctx)
  const stream = new Stream(ctx)
  const misses: string[] = []
  const screen = (await ctx.page.evaluate('({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio })')) as { w: number; h: number; dpr: number }
  const gpu = await gpuInfo(ctx)
  ctx.info('window', `${String(screen.w)} × ${String(screen.h)} CSS px at DPR ${String(screen.dpr)}`)
  ctx.info('gpu', gpu.onGpu ? 'Canvas 2D drew on the GPU' : 'Canvas 2D drew in software: these frame rates are a floor')

  const bySize = [...rows].sort((a, b) => sizeOf(b) - sizeOf(a))
  const largest = bySize[0]
  if (largest === undefined) throw new Error('No runs')

  if (isSpec(ctx)) {
    // A run whose title no other run shares, opened the way a person opens one.
    await ctx.step('a run opens from Ctrl+K or its address and its river draws', async () => {
      const short = corpusRun(ctx, rows, 'river-short')
      const opened = await fromPalette(ctx, short)
      if (opened === null) {
        ctx.info('open route', 'Ctrl+K did not list this run; opened it by its address to continue the perf phases')
        await openRiver(ctx, short.runId)
        return
      }
      const frame = await riverFrameOf(ctx, short.runId, opened.at)
      ctx.info('from Ctrl+K', `Enter to the first full frame ${(frame.at - opened.at).toFixed(0)} ms`)
    })
  }

  await ctx.step('the largest transcript opens', async () => {
    const act = (): Promise<void> => open(ctx, 'largest', largest, [largest], BUDGET.largestReplyMs, misses, BUDGET.largestReplyMs)
    if (ctx.args.includes('--profile')) await profiled(ctx, act)
    else await act()
  })
  await ctx.step('a median run opens', async () => {
    // The palette lists a few runs per title query: it opens whichever run of the median's shape it lists.
    const median = medianBySteps(rows.filter((r) => r.steps > 0))
    await open(ctx, 'median', median, lookalikes(rows, median), BUDGET.medianReplyMs, misses)
  })

  if (ctx.args.includes('--open-only')) {
    await ctx.step('screenshot of the opened run', async () => {
      await ctx.screenshot('record-perf-open-only')
    })
    if (misses.length > 0) throw new Error(`Over budget: ${misses.join('; ')}`)
    return
  }

  const busiest = most(rows, (r) => r.steps)
  // Opening and playback can both request pages and step details.
  const apiStart = await startApiSample(ctx)
  await ctx.step('frames while zooming, panning, playing and hovering on the run with the most steps', async () => {
    await openRiver(ctx, busiest.runId)
    await sleep(1000)
    const s = await stateWhen(ctx, 'no state', (q) => q.complete, ctx.timeoutSeconds * 1000)
    const p = await page(ctx)
    const mid = { x: p.rect.left + s.plot.left + s.plot.width / 2, y: p.rect.top + s.plot.y0 + 40 }
    ctx.info('frames run', `${busiest.runId}: ${String(busiest.steps)} steps, ${String(s.steps)} on the river`)
    const phases: readonly (readonly [string, () => Promise<void>])[] = [
      ['zoom in', async () => {
        await ctx.page.mouse.move(mid.x, mid.y)
        for (let i = 0; i < 60; i += 1) {
          await ctx.page.mouse.wheel(0, -60)
          await sleep(16)
        }
      }],
      ['pan', async () => {
        await ctx.page.mouse.move(mid.x, mid.y)
        await ctx.page.mouse.down()
        for (let i = 0; i < 90; i += 1) {
          await ctx.page.mouse.move(mid.x + Math.sin(i / 12) * s.plot.width * 0.4, mid.y)
          await sleep(16)
        }
        await ctx.page.mouse.up()
      }],
      ['zoom out', async () => {
        await ctx.page.mouse.move(mid.x, mid.y)
        for (let i = 0; i < 60; i += 1) {
          await ctx.page.mouse.wheel(0, 60)
          await sleep(16)
        }
      }],
      ['play at 8×', async () => {
        const speed = ctx.page.getByRole('button', { name: /^Speed / })
        while ((await speed.textContent()) !== '8×') await speed.click()
        await ctx.page.getByRole('button', { name: 'Play' }).click()
        await stateWhen(ctx, 'playback did not start', (q) => q.playing)
        await stateWhen(ctx, '8× playback did not reach the end', playbackReachedEnd, Math.min(ctx.timeoutSeconds * 1000, 30_000))
      }],
      ['hover sweep', async () => {
        for (let i = 0; i <= 90; i += 1) {
          await ctx.page.mouse.move(p.rect.left + s.plot.left + (s.plot.width * i) / 90, p.rect.top + s.plot.y0)
          await sleep(16)
        }
      }],
    ]
    ctx.info('frame target', `at least 60 fps; frame p95 ≤ ${String(BUDGET.frameP95Ms)} ms`)
    for (const [name, act] of phases) {
      let t: Awaited<ReturnType<typeof timed>> | undefined
      const measure = async (): Promise<void> => {
        t = await timed(ctx, act)
      }
      if (name === 'play at 8×' && ctx.args.includes('--profile')) await profiled(ctx, measure)
      else await measure()
      if (t === undefined) throw new Error(`${name}: nothing was timed`)
      ctx.info(name, `${timingText(t)}; target at least 60 fps and frame p95 ≤ ${String(BUDGET.frameP95Ms)} ms`)
      misses.push(...frameMisses(name, t))
    }
  })

  await ctx.step('paging and step detail reply times', async () => {
    await quiet(ctx)
    const viewport = ctx.page.locator('[data-testid="step-table"] [data-slot="table-viewport"]')
    for (let i = 1; i <= 20; i += 1) {
      await viewport.evaluate((v, share) => {
        v.scrollTop = (v.scrollHeight * share) / 20
      }, i)
      await sleep(120)
    }
    await viewport.evaluate((v) => {
      v.scrollTop = 0
    })
    await sleep(200)
    await ctx.page.locator('[data-testid="step-table"] tr[data-row-id] td').first().click()
    for (let i = 0; i < 40; i += 1) {
      await ctx.page.keyboard.press('ArrowDown')
      await sleep(120)
    }
    const sample = await collectApiReplies(ctx, busiest.runId, apiStart, Math.min(ctx.timeoutSeconds * 1000, 10_000))
    const api = apiMisses(sample.replies, { getRecordSteps: BUDGET.stepsP95Ms, getStepDetail: BUDGET.detailP95Ms }, busiest.steps)
    for (const [call, line] of api.lines) ctx.info(call, line)
    misses.push(...sample.misses, ...api.misses)
  })

  await ctx.step('memory after the four largest runs in a row', async () => {
    for (const r of bySize.slice(0, 4)) await openRiver(ctx, r.runId)
    await sleep(1000)
    const note = await stream.until('records-held', () => stream.notes.filter((n) => n.detail['kind'] === 'records-held').at(-1))
    const held = Array.isArray(note.detail['runIds']) ? note.detail['runIds'].length : 0
    const m = await memory(ctx)
    ctx.info('held', `${String(held)} runs held, ${mb(num(note.detail['bytes']))} of files; ${m.heap === null ? 'reader worker heap unavailable' : `reader worker heap ${mb(m.heap)}`}; largest app process ${mb(m.processes)} private (reader heap target < ${mb(BUDGET.memoryBytes)})`)
    misses.push(...heapMisses(m.heap, BUDGET.memoryBytes))
  })

  if (misses.length > 0) throw new Error(`Over budget: ${misses.join('; ')}`)
}

export default defineCheck({
  description: 'The record page measured: open times with progress, frame times in five phases, reply times and memory after the four largest runs.',
  flags: ['--spec-dataset', '--profile', '--open-only'],
  prepare: prepareRecord,
  run,
})
