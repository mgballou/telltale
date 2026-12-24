/// <reference lib="dom" />
// `steps`: the step table in the built app, scrolled from top to bottom.
//
//   node scripts/app-check.mjs steps --timeout 300                  your run with the most steps
//   node scripts/app-check.mjs steps --spec-dataset --timeout 300   the long corpus run
//
// Prints rows reached against steps plus waits, getRecordSteps calls, frames per second and the
// slowest frame; checks every wait row, counts error and unpriced rows, and moves with Up and Down.

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import { num, sleep } from '../app-check-m1/scan.ts'
import { calls, corpusRun, indexRows, isSpec, lastCall, most, openRiver, prepareRecord, quiet, tableRows, timed, timingText } from './record-ui.ts'

/** Scrolls a few rows each frame, waiting where rows are still on the way, and keeps what it saw. */
const SCROLL = `new Promise((done) => {
  const v = document.querySelector('[data-testid="step-table"] [data-slot="table-viewport"]')
  const seen = new Set()
  const waits = new Set(), badWaits = new Set(), errors = new Set(), unpriced = new Set()
  v.scrollTop = 0
  const loop = () => {
    let pending = false
    for (const tr of v.querySelectorAll('tr[data-row-id]')) {
      const id = tr.dataset.rowId
      if (id.startsWith('pending:')) { pending = true; continue }
      seen.add(id)
      const cells = [...tr.querySelectorAll('td')].map((td) => td.textContent.trim())
      if (tr.dataset.tone === 'wait') {
        waits.add(id)
        if (tr.querySelector('[data-slot="tool-dot"]') !== null || cells[0] !== '—' || !cells[5].startsWith('waited on you')) badWaits.add(id)
      }
      if (tr.dataset.tone === 'error') errors.add(id)
      if (cells[3] === 'est. —') unpriced.add(id)
    }
    if (!pending && v.scrollTop + v.clientHeight >= v.scrollHeight - 1) {
      done({ seen: seen.size, waits: waits.size, badWaits: badWaits.size, errors: errors.size, unpriced: unpriced.size })
      return
    }
    if (!pending) v.scrollTop += 240
    requestAnimationFrame(loop)
  }
  requestAnimationFrame(loop)
})`

async function run(ctx: CheckContext): Promise<void> {
  const rows = await indexRows(ctx)
  const pick = isSpec(ctx) ? corpusRun(ctx, rows, 'river-long') : most(rows, (r) => r.steps)

  await ctx.step('the table scrolls every step and wait', async () => {
    await openRiver(ctx, pick.runId)
    await quiet(ctx)
    const since = await lastCall(ctx)
    let got: Record<string, unknown> = {}
    const timing = await timed(ctx, async () => {
      got = (await ctx.page.evaluate(SCROLL)) as Record<string, unknown>
    })
    // The table asks for every session; the river asks for named ones.
    const asked = (await calls(ctx, since)).filter((c) => c['call'] === 'getRecordSteps' && c['sessionIds'] === null)
    ctx.info('rows', `${pick.runId}: ${String(num(got['seen']))} rows reached; the index holds ${String(pick.steps)} steps and ${String(pick.waits)} waits`)
    ctx.info('paging', `${String(asked.length)} getRecordSteps calls while scrolling`)
    ctx.info('scrolling', timingText(timing))
    ctx.info('wait rows', `${String(num(got['waits']))} seen, ${String(num(got['badWaits']))} with a dot, a number or other words; ${String(num(got['errors']))} error rows; ${String(num(got['unpriced']))} read est. —`)
    if (num(got['seen']) !== pick.steps + pick.waits) throw new Error('Not every row was reached')
    if (num(got['waits']) !== pick.waits || num(got['badWaits']) !== 0) throw new Error('A wait row is wrong')
  })

  await ctx.step('Up and Down move the selected row', async () => {
    const short = isSpec(ctx) ? corpusRun(ctx, rows, 'river-short') : pick
    await openRiver(ctx, short.runId)
    await ctx.page.locator('[data-testid="step-table"] tr[data-row-id] td').nth(0).click()
    const at = async (): Promise<number> => (await tableRows(ctx)).findIndex((r) => r.selected)
    const got = [await at()]
    for (const key of ['ArrowDown', 'ArrowDown', 'ArrowUp']) {
      await ctx.page.keyboard.press(key)
      await sleep(80)
      got.push(await at())
    }
    ctx.info('keys', `rows selected: ${got.join(', ')}`)
    if (JSON.stringify(got) !== '[0,1,2,1]') throw new Error('Up and Down did not move one row')
    await quiet(ctx)
    await ctx.screenshot('steps')
  })
}

export default defineCheck({
  description: 'The step table: every step and wait reached by scrolling, paging calls, frame rate, wait rows, Up and Down.',
  flags: ['--spec-dataset'],
  prepare: prepareRecord,
  run,
})
