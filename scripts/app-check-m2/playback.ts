/// <reference lib="dom" />
// `playback`: the playhead and the scrubber in the built app.
//
//   node scripts/app-check.mjs playback --timeout 300                  your median run
//   node scripts/app-check.mjs playback --spec-dataset --timeout 300   the short and long corpus runs
//
// Plays and prints the playhead's place each 100 ms, the pace across idle breaks against the pace
// across active time, and frames per second; drags the slider; presses Space on the river; reads
// the slider's ARIA values. With --spec-dataset it checks the long run's turn ticks and brush.

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import { num, sleep } from '../app-check-m1/scan.ts'
import { corpusRun, frames, indexRows, isSpec, medianBySteps, openRiver, page, prepareRecord, quiet, records, stateWhen, timed, timingText } from './record-ui.ts'

/** Samples the playhead every frame for `ms`. */
const watchPlayhead = (ms: number): string => `new Promise((done) => {
  const out = []
  const t0 = performance.now()
  const loop = (now) => {
    const m = /"playheadU":([0-9.e-]+)/.exec(document.querySelector('[data-testid="river"]').dataset.state ?? '')
    if (m) out.push([now - t0, Number(m[1])])
    if (now - t0 < ${String(ms)}) requestAnimationFrame(loop)
    else done(out)
  }
  requestAnimationFrame(loop)
})`

async function run(ctx: CheckContext): Promise<void> {
  const rows = await indexRows(ctx)
  const pick = isSpec(ctx) ? corpusRun(ctx, rows, 'river-short') : medianBySteps(rows.filter((r) => r.steps >= 3))

  const { mark } = await openRiver(ctx, pick.runId)
  const first = await stateWhen(ctx, 'the river wrote no state', () => true)
  // Each break's place on the axis, in u, at the whole view.
  const breaks = records(mark.detail['breaks']).map((b) => {
    const s = b['stream'] as { x0: number; x1: number }
    return { u0: (s.x0 - first.plot.left) / first.plot.width, u1: (s.x1 - first.plot.left) / first.plot.width }
  })

  await ctx.step('play: the playhead crosses breaks at the pace of active time', async () => {
    await quiet(ctx)
    let samples: [number, number][] = []
    const timing = await timed(ctx, async () => {
      await ctx.page.getByRole('button', { name: 'Play' }).click()
      samples = (await ctx.page.evaluate(watchPlayhead(8500))) as [number, number][]
    })
    const every100 = samples.filter((s, i) => i === 0 || Math.floor(s[0] / 100) !== Math.floor((samples[i - 1]?.[0] ?? 0) / 100))
    ctx.info('playhead each 100 ms (u)', every100.slice(0, 20).map((s) => s[1].toFixed(3)).join(' '))
    let inBreak = { u: 0, ms: 0 }
    let active = { u: 0, ms: 0 }
    for (let i = 1; i < samples.length; i += 1) {
      const [t0, u0] = samples[i - 1] ?? [0, 0]
      const [t1, u1] = samples[i] ?? [0, 0]
      if (u1 <= u0 || u1 >= 1) continue
      const middle = (u0 + u1) / 2
      const target = breaks.some((b) => middle > b.u0 && middle < b.u1) ? inBreak : active
      target.u += u1 - u0
      target.ms += t1 - t0
    }
    const pace = (p: { u: number; ms: number }): number => (p.ms === 0 ? Number.NaN : (p.u * first.plot.width * 1000) / p.ms)
    ctx.info('pace', breaks.length === 0 ? `no idle break in this run; ${pace(active).toFixed(0)} px/s` : `${pace(inBreak).toFixed(0)} px/s across ${String(breaks.length)} breaks, ${pace(active).toFixed(0)} px/s across active time`)
    ctx.info('playing', timingText(timing))
    if (breaks.length > 0 && Math.abs(pace(inBreak) / pace(active) - 1) > 0.1) throw new Error('A break is not crossed at the pace of active time')
  })

  await ctx.step('dragging the slider puts the playhead there, and the readout says when', async () => {
    const slider = ctx.page.getByTestId('playback-slider')
    const box = await slider.boundingBox()
    if (box === null) throw new Error('No slider')
    await ctx.page.mouse.move(box.x + box.width * 0.2, box.y + box.height / 2)
    await ctx.page.mouse.down()
    await ctx.page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2, { steps: 8 })
    await ctx.page.mouse.up()
    const st = await stateWhen(ctx, 'the playhead did not follow the slider', (s) => s.playheadU !== null && Math.abs(s.playheadU - 0.6) < 0.01)
    const readout = await ctx.page.getByTestId('playback-readout').textContent()
    const aria = await slider.evaluate((el) => `role ${el.getAttribute('role') ?? ''}, min ${el.getAttribute('aria-valuemin') ?? ''}, max ${el.getAttribute('aria-valuemax') ?? ''}, now ${el.getAttribute('aria-valuenow') ?? ''}`)
    ctx.info('slider', `dragged to 0.600 of the axis: playhead ${(st.playheadU ?? 0).toFixed(3)}, readout ${readout ?? ''}; ${aria}`)
  })

  await ctx.step('Space plays and pauses while the river has focus', async () => {
    await ctx.page.getByTestId('river-canvas').focus()
    await ctx.page.keyboard.press('Space')
    await stateWhen(ctx, 'Space did not play', (s) => s.playing)
    await ctx.page.keyboard.press('Space')
    await stateWhen(ctx, 'Space did not pause', (s) => !s.playing)
    ctx.info('space', 'played, then paused')
  })
  await quiet(ctx)
  await ctx.screenshot('playback-short')

  if (!isSpec(ctx)) return
  await ctx.step('the long run: a tick per turn, and the brush sets the view', async () => {
    const long = corpusRun(ctx, rows, 'river-long')
    await openRiver(ctx, long.runId)
    const ticks = await ctx.page.getByTestId('turn-tick').count()
    const mode = await ctx.page.getByTestId('playback').getAttribute('data-mode')
    ctx.info('long controls', `${mode ?? ''} mode; ${String(ticks)} ticks for ${String(long.turns)} turns`)
    if (mode !== 'long' || ticks !== num(long.turns)) throw new Error('The long controls are wrong')
    const map = await ctx.page.getByTestId('minimap').boundingBox()
    if (map === null) throw new Error('No map')
    const y = map.y + map.height / 2
    // Narrow the brush from its right edge, then drag it along.
    await ctx.page.mouse.move(map.x + map.width - 2, y)
    await ctx.page.mouse.down()
    await ctx.page.mouse.move(map.x + map.width * 0.25, y, { steps: 6 })
    await ctx.page.mouse.up()
    await ctx.page.mouse.move(map.x + map.width * 0.12, y)
    await ctx.page.mouse.down()
    await ctx.page.mouse.move(map.x + map.width * 0.52, y, { steps: 6 })
    await ctx.page.mouse.up()
    await frames(ctx)
    await sleep(100)
    const view = (await page(ctx)).state?.view
    const brush = await ctx.page.getByTestId('minimap-brush').evaluate((el) => ({ left: Number.parseFloat((el as HTMLElement).style.left) / 100, width: Number.parseFloat((el as HTMLElement).style.width) / 100 }))
    ctx.info('brush', `brush ${brush.left.toFixed(3)} + ${brush.width.toFixed(3)}; river view ${view?.startU.toFixed(3) ?? '—'} to ${view?.endU.toFixed(3) ?? '—'}`)
    if (view === undefined || Math.abs(view.startU - brush.left) > 0.002 || Math.abs(view.endU - view.startU - brush.width) > 0.002 || view.startU < 0.3) throw new Error('The brush does not set the view')
    await quiet(ctx)
    await ctx.screenshot('playback-long')
  })
}

export default defineCheck({
  description: 'The playhead and scrubber: pace across idle breaks, slider drag, Space, ARIA values, and the long run’s turn ticks and brush.',
  flags: ['--spec-dataset'],
  prepare: prepareRecord,
  run,
})
