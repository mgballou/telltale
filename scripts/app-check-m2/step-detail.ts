/// <reference lib="dom" />
// `step-detail`: one selection across the river, the table, the scrubber and the detail.
//
//   node scripts/app-check.mjs step-detail --timeout 300                  your median run
//   node scripts/app-check.mjs step-detail --spec-dataset --timeout 300   the corpus runs
//
// Selects in each view and checks the others show the same step, with the time to the detail;
// prints each panel's kind and line counts, never its text; selects a wait; plays.

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import { sleep } from '../app-check-m1/scan.ts'
import type { Mark } from '../app-check-m1/scan.ts'
import { addPriceRuns, PRICE_RUNS, priceRunId } from './record.ts'
import type { Detail, TableRow } from './record-ui.ts'
import { clickRow, corpusRun, detail, detailOf, findRow, indexRows, isSpec, medianBySteps, openRiver, page, prepareRecord, quiet, records, stateWhen, tableRows } from './record-ui.ts'

function prepare(profile: string, args: readonly string[]): void {
  prepareRecord(profile, args)
  if (args.includes('--spec-dataset')) addPriceRuns(profile)
}

const panel = (d: Detail): string =>
  `${d.kind}: command ${d.command ? 'shown' : '—'}, ${String(d.outputLines)} output lines (${String(d.failLines)} red), file ${d.file ? 'shown' : '—'}, query ${d.query ? 'shown' : '—'}, diff +${String(d.diffAdds)} -${String(d.diffDels)}${d.lane ? ', sub-agent badge' : ''}${d.errorBadge ? ', ERROR badge' : ''}`

/** The waits a frame mark drew, once it is the run on screen's and holds the wait just picked. */
function drawnWaitCount(mark: Pick<Mark, 'detail'>, onScreen: string | null, waitId: string): number {
  if (mark.detail['runId'] !== onScreen) throw new Error('The river frame belongs to a different run')
  const drawn = [...records(mark.detail['waitGaps']).map((g) => g['id']), ...((mark.detail['waitsInBreaks'] as unknown[]) ?? [])]
  if (!drawn.includes(waitId)) throw new Error('The river frame does not hold the picked wait')
  return drawn.length
}

/** The river writes its state on the next frame, so wait for the selection to leave `before`. */
async function agree(ctx: CheckContext, label: string, from: number, before: string | null): Promise<void> {
  const s = await stateWhen(ctx, `${label}: the river's selection did not change`, (q) => q.selected !== null && q.selected !== before)
  const id = s.selected ?? ''
  const d = await detailOf(ctx, id)
  const ms = Date.now() - from
  await sleep(150)
  const row = (await tableRows(ctx)).find((r) => r.selected)
  ctx.info(label, `river ${id === d.step ? 'and detail agree' : 'and detail DIFFER'}; table ${row?.id === id ? 'agrees' : 'DIFFERS'}; detail ${d.kind} drawn within ${String(ms)} ms of the click`)
  if (row?.id !== id || d.step !== id) throw new Error(`${label}: the views disagree`)
}

/** A wait selects its gap and shows its length, span and prompt, on `runId` reopened for it. */
export async function checkWait(ctx: CheckContext, runId: string): Promise<void> {
  // The pricing check before this switched runs. Reopen this run so the row and its frame mark match.
  const { mark: waitMark } = await openRiver(ctx, runId)
  const row = await findRow(ctx, (r) => r.tone === 'wait')
  if (row === null) throw new Error('This run has no wait')
  await clickRow(ctx, row.id)
  const d = await detailOf(ctx, row.id)
  const s = await stateWhen(ctx, 'the river did not select the wait', (q) => q.selectedWait === row.id)
  if (s.runId !== runId) throw new Error('The wait’s row belongs to a different run')
  const drawnWaits = drawnWaitCount(waitMark, s.runId, row.id)
  ctx.info('wait', `river selects it (${s.selectedWait === row.id ? 'same id' : 'other'}), ${String(drawnWaits)} waits drawn with no dot; table row dot: ${row.dot ? 'YES' : 'none'}; detail "${d.heading}", prompt ${d.prompt ? 'shown' : 'MISSING'}`)
  if (row.dot || !d.heading.startsWith('Wait · ') || !d.prompt) throw new Error('The wait reads wrong')
}

async function run(ctx: CheckContext): Promise<void> {
  const rows = await indexRows(ctx)
  const pick = isSpec(ctx) ? corpusRun(ctx, rows, 'river-short') : medianBySteps(rows.filter((r) => r.steps >= 5 && r.waits >= 1))
  const { mark } = await openRiver(ctx, pick.runId)

  await ctx.step('a dot, a table row and a point on the scrubber each select everywhere', async () => {
    const p = await page(ctx)
    const xs = (mark.detail['dotX'] as number[]) ?? []
    const ys = (mark.detail['dotY'] as number[]) ?? []
    const i = xs.findIndex((x, k) => k > 0 && x - (xs[k - 1] ?? -99) > 14 && (xs[k + 1] ?? 1e9) - x > 14)
    const selected = async (): Promise<string | null> => (await page(ctx)).state?.selected ?? null
    let before = await selected()
    let from = Date.now()
    await ctx.page.mouse.click(Math.round(p.rect.left + (xs[Math.max(0, i)] ?? 0)), Math.round(p.rect.top + (ys[Math.max(0, i)] ?? 0)))
    await agree(ctx, 'river dot', from, before)
    const other = (await tableRows(ctx)).filter((r) => r.tone !== 'wait' && !r.selected)[1]
    if (other === undefined) throw new Error('No other row in view')
    before = await selected()
    from = Date.now()
    await clickRow(ctx, other.id)
    await agree(ctx, 'table row', from, before)
    const box = await ctx.page.getByTestId('playback-slider').boundingBox()
    if (box === null) throw new Error('No slider')
    before = await selected()
    from = Date.now()
    await ctx.page.mouse.click(box.x + box.width * 0.7, box.y + box.height / 2)
    await agree(ctx, 'scrubber point', from, before)
  })

  await ctx.step('each kind of step shows what it did', async () => {
    const wanted: readonly (readonly [string, (r: TableRow) => boolean, (d: Detail) => boolean])[] = [
      ['Command', (r) => r.cells[2] === 'Command', (d) => d.command],
      ['Edit', (r) => r.cells[2] === 'Edit', (d) => d.file && d.diffAdds + d.diffDels > 0],
      ['Read', (r) => r.cells[2] === 'Read', (d) => d.file],
      ['Web', (r) => r.cells[2] === 'Web', (d) => d.query],
      ['sub-agent step', (r) => /^(sub-agent [A-Z]+|[\w-]+) · /.test(r.cells[5] ?? ''), (d) => d.lane],
      ['error step', (r) => r.tone === 'error', (d) => d.errorBadge],
      ['unpriced step', (r) => r.cells[3] === 'Est. —' && r.tone !== 'wait', (d) => d.heading.includes('Est. —')],
    ]
    for (const [label, find, holds] of wanted) {
      const row = await findRow(ctx, find)
      if (row === null) {
        ctx.info(label, 'none in this run')
        continue
      }
      await clickRow(ctx, row.id)
      const d = await detailOf(ctx, row.id)
      ctx.info(label, panel(d))
      if (!holds(d)) throw new Error(`${label}: the panel is missing its part`)
    }
  })

  await ctx.step('a fictional unpriced step agrees across the river, table and detail', async () => {
    if (!isSpec(ctx)) return
    await openRiver(ctx, priceRunId(PRICE_RUNS.none))
    const row = await findRow(ctx, (r) => r.cells[3] === 'Est. —' && r.tone !== 'wait')
    if (row === null) throw new Error('The fictional unpriced run has no unpriced step')
    await clickRow(ctx, row.id)
    const d = await detailOf(ctx, row.id)
    const s = await stateWhen(ctx, 'the river did not select the unpriced step', (q) => q.selected === row.id)
    const selected = (await tableRows(ctx)).find((r) => r.selected)
    ctx.info('unpriced step', `river, table and detail ${s.selected === row.id && selected?.id === row.id && d.step === row.id ? 'agree' : 'DIFFER'}; row and detail both read Est. —`)
    if (selected?.id !== row.id || d.step !== row.id || !d.heading.includes('Est. —')) throw new Error('The river, table and detail disagree on the unpriced step')
  })

  await ctx.step('a wait selects its gap and shows its length, span and prompt', () => checkWait(ctx, pick.runId))

  await ctx.step('playing selects each step as the playhead passes', async () => {
    await ctx.page.getByTestId('playback-slider').focus()
    await ctx.page.keyboard.press('Home')
    await ctx.page.keyboard.press('Space')
    const seen = new Set<string>()
    const shown = new Set<string>()
    for (let i = 0; i < 30; i += 1) {
      await sleep(150)
      const row = (await tableRows(ctx)).find((r) => r.selected)
      if (row !== undefined) seen.add(row.id)
      shown.add((await detail(ctx)).step)
    }
    await ctx.page.keyboard.press('Space')
    ctx.info('playing', `over 4.5 s the table selected ${String(seen.size)} different rows and the detail showed ${String(shown.size)} different steps`)
    if (seen.size < 3 || shown.size < 3) throw new Error('The table and detail did not follow play')
  })

  await ctx.step('screenshots', async () => {
    const command = await findRow(ctx, (r) => r.cells[2] === 'Command')
    if (command !== null) await clickRow(ctx, command.id)
    await sleep(300)
    await ctx.screenshot('step-detail-command')
    if (!isSpec(ctx)) return
    await openRiver(ctx, corpusRun(ctx, rows, 'river-long').runId)
    const edit = await findRow(ctx, (r) => r.cells[2] === 'Edit')
    if (edit !== null) await clickRow(ctx, edit.id)
    await quiet(ctx)
    await sleep(300)
    await ctx.screenshot('step-detail-edit')
  })
}

export default defineCheck({
  description: 'One selection across river, table, scrubber and detail: agreement and time to draw, each kind’s panel, waits, and following play.',
  flags: ['--spec-dataset'],
  prepare,
  run,
})
