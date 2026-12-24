/// <reference lib="dom" />
// `river-groups`: a long run's sub-agents grouped by hour in the built app.
//
//   node scripts/app-check.mjs river-groups --timeout 300                  your run with the most sub-agents
//   node scripts/app-check.mjs river-groups --spec-dataset --timeout 300   the long corpus run
//
// At full width prints px per sub-agent, hour marks against hour groups, their counts against
// sub-agents and the lanes drawn; zooms in and out printing what is drawn; clicks a mark and the
// chip; and prints the sessions of every getRecordSteps call.

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import { num, sleep } from '../app-check-m1/scan.ts'
import type { RiverState } from './record-ui.ts'
import { calls, corpusRun, frames, indexRows, isSpec, lastCall, most, openRiver, page, prepareRecord, quiet, stateWhen } from './record-ui.ts'

const GROUP_PX = 4

const drawn = (s: RiverState): string => `${s.pxPerSubAgent?.toFixed(2) ?? '—'} px per sub-agent: ${String(s.glyphs.length)} hour marks, ${String(s.lanesAbove + s.lanesBelow)} lanes`

async function run(ctx: CheckContext): Promise<void> {
  const rows = await indexRows(ctx)
  const pick = isSpec(ctx) ? corpusRun(ctx, rows, 'river-long') : most(rows, (r) => r.subAgents)
  const root = pick.runId.slice(pick.runId.indexOf(':') + 1)
  const since = await lastCall(ctx)
  const asked = async (): Promise<string> => {
    const list = (await calls(ctx, since)).filter((c) => c['call'] === 'getRecordSteps' && c['runId'] === pick.runId && Array.isArray(c['sessionIds']))
    return list.length === 0 ? 'none' : list.map((c) => { const ids = c['sessionIds'] as string[]; return ids.length === 1 && ids[0] === root ? 'main stream' : `${String(ids.length)} sub-agents` }).join(', ')
  }

  const full = await ctx.step('at full width, one mark an hour and no lanes', async () => {
    const { mark } = await openRiver(ctx, pick.runId)
    await sleep(400)
    const s = await stateWhen(ctx, 'the river wrote no state', () => true)
    const sum = s.glyphs.reduce((n, g) => n + g.count, 0)
    ctx.info('full width', `${pick.runId}: ${drawn(s)}; ${String(num(mark.detail['groups']))} hour groups in the reply; counts sum to ${String(sum)} of ${String(num(mark.detail['subAgents']))} sub-agents`)
    ctx.info('calls while folded', await asked())
    if (str(mark.detail['playbackMode']) !== 'long') throw new Error('This run is not a long one, so it does not group')
    if (s.glyphs.length !== num(mark.detail['groups']) || sum !== num(mark.detail['subAgents']) || s.lanesAbove + s.lanesBelow !== 0) throw new Error('The hour marks do not add up')
    if ((await asked()).includes('sub-agents')) throw new Error('A folded run asked for sub-agent steps')
    await quiet(ctx)
    await ctx.screenshot('river-groups-folded')
    return s
  })

  await ctx.step('zooming in brings lanes at the threshold, and zooming out brings the marks back', async () => {
    const p = await page(ctx)
    const g = full.glyphs[Math.floor(full.glyphs.length / 2)]
    const x = Math.round(p.rect.left + (g?.x ?? full.plot.left + full.plot.width / 2))
    await ctx.page.mouse.move(x, Math.round(p.rect.top + full.plot.y0 + 45))
    let s = full
    let steps = 0
    while (s.glyphs.length > 0 && steps < 20) {
      await ctx.page.mouse.wheel(0, -400)
      await sleep(200)
      s = await stateWhen(ctx, 'no state', () => true)
      steps += 1
      ctx.info(`zoom in ${String(steps)}`, drawn(s))
      if ((s.pxPerSubAgent ?? 0) >= GROUP_PX !== (s.glyphs.length === 0) && s.pxPerSubAgent !== null) throw new Error('The marks do not follow the threshold')
    }
    if (s.glyphs.length > 0) throw new Error('Zooming in never drew lanes')
    await sleep(400)
    ctx.info('calls once zoomed in', await asked())
    await quiet(ctx)
    await ctx.screenshot('river-groups-zoomed')
    await ctx.page.mouse.move(x, Math.round(p.rect.top + full.plot.y0 + 45))
    for (let i = 0; i < steps + 4; i += 1) await ctx.page.mouse.wheel(0, 400)
    const out = await stateWhen(ctx, 'the marks never came back', (q) => q.glyphs.length === full.glyphs.length)
    ctx.info('zoomed back out', drawn(out))
  })

  await ctx.step('a click opens one hour; the chip opens and folds them all', async () => {
    const p = await page(ctx)
    const g = full.glyphs[0]
    if (g === undefined) throw new Error('No hour mark')
    await ctx.page.mouse.click(Math.round(p.rect.left + g.x), Math.round(p.rect.top + g.y))
    const one = await stateWhen(ctx, 'the click opened nothing', (s) => s.glyphs.length === full.glyphs.length - 1)
    ctx.info('one hour open', `${drawn(one)}; its mark counted ${String(g.count)}`)
    if (one.lanesAbove + one.lanesBelow !== g.count) throw new Error('The open hour does not show its lanes')
    await ctx.page.getByRole('button', { name: /sub-agents grouped by hour/ }).click()
    const all = await stateWhen(ctx, 'the chip opened nothing', (s) => s.glyphs.length === 0)
    await frames(ctx)
    ctx.info('chip: all open', drawn(all))
    await ctx.page.getByRole('button', { name: /click to group by hour/ }).click()
    const again = await stateWhen(ctx, 'the chip did not fold', (s) => s.glyphs.length === full.glyphs.length)
    ctx.info('chip: folded', drawn(again))
    await sleep(400)
    ctx.info('every call', await asked())
  })
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

export default defineCheck({
  description: 'A long run groups its sub-agents by hour: marks and counts, zoom to lanes and back, click and chip, and what the river asks the reader.',
  flags: ['--spec-dataset'],
  prepare: prepareRecord,
  run,
})
