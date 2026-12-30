/// <reference lib="dom" />
// `failures`: from opening a long run to its first failed step, and on through the rest.
//
//   node scripts/app-check.mjs failures --timeout 120
//
// The profile holds one made-up run of 2,500 steps, seven failed, in the first and the last page
// and between. The check reads the count, goes to the first failure by the strip, then through all
// by key and back by button. At each it holds the table, the river and the detail to the same step.
// Then it turns "Failed only" on and off, and types the keys into the search box.

import { strict as assert } from 'node:assert'

import { FAILED_RUN, prepareFailedRun } from '../../app-check-m2/failed-run.ts'
import { detailOf, openRiver, page as riverPage, quiet, stateWhen, tableRows } from '../../app-check-m2/record-ui.ts'
import type { TableRow } from '../../app-check-m2/record-ui.ts'
import { defineCheck } from '../check-api.ts'
import type { CheckContext } from '../check-api.ts'

const { failed, steps, streak, streakFrom } = FAILED_RUN
const number = (n: number): string => n.toLocaleString('en-US')

/** Waits until the table, the river and the detail all show step `n`, with its output open. */
async function allShow(ctx: CheckContext, n: number): Promise<void> {
  const river = await stateWhen(ctx, `the river did not select step ${String(n)}`, (s) => s.selectedSequence === n, 10_000)
  if (river.selected === null) throw new Error('The river selected no step')
  const shown = await detailOf(ctx, river.selected)
  assert.ok(shown.heading.startsWith(`Step ${number(n)} `), `The detail reads "${shown.heading}"`)
  assert.ok(shown.errorBadge && shown.command && shown.outputLines === 2 && shown.failLines === 1, 'The detail does not show the failed command with its output')
  await ctx.page.locator(`[data-testid="step-table"] tr[data-row-id="${river.selected}"][aria-selected="true"]`).waitFor({ timeout: 10_000 })
  const row = (await tableRows(ctx)).find((r) => r.selected)
  assert.equal(row?.cells[0], number(n), 'The table selected another row')
  assert.equal(row.tone, 'error')
  assert.equal(await ctx.page.locator('[data-testid="step-table"] tr[aria-selected="true"] [role="img"][aria-label="failed"]').count(), 1, 'The selected row does not say it failed')
  assert.equal(await ctx.page.getByTestId('failure-place').textContent(), `${String(failed.indexOf(n as never) + 1)} of ${String(failed.length)}`)
}

export default defineCheck({
  description: 'Open a long made-up run, read how many steps failed, and go through each failure by strip, key, button and switch',
  prepare: (profile) => { prepareFailedRun(profile) },
  async run(ctx: CheckContext) {
    const { page } = ctx
    const next = page.getByRole('button', { name: 'Next failure (N)' })
    const previous = page.getByRole('button', { name: 'Previous failure (P)' })
    const only = page.getByRole('checkbox', { name: 'Failed only' })
    const table = page.getByTestId('step-table')

    await ctx.step('the strip and the table say how many steps failed', async () => {
      await page.getByTestId('app-shell').waitFor()
      // The page asks again as the first scan fills the index, so it can open before the scan ends.
      await openRiver(ctx, `claude_code:${FAILED_RUN.sessionId}`)
      const cell = page.locator('[data-testid="stat-cell"][data-label="Failed"]')
      assert.equal(await cell.locator('[data-slot="value"]').textContent(), `${String(failed.length)} failed`)
      assert.equal(await page.getByTestId('failure-count').textContent(), `${String(failed.length)} of ${number(steps)} steps failed`)
      assert.equal(await page.locator('[data-testid="stat-cell"][data-label="Limit stops"] [data-slot="value"]').textContent(), String(FAILED_RUN.limitStops))
      await quiet(ctx)
      await ctx.screenshot('failures-opened')
    })

    await ctx.step('the river marks every failure and the limit stop', async () => {
      const state = (await riverPage(ctx)).state
      assert.equal((state?.failures ?? []).reduce((sum, m) => sum + m.count, 0), failed.length)
      assert.deepEqual((state?.limitStops ?? []).map((m) => m.label), ['limit stop'])
      const legend = (await riverPage(ctx)).legend
      assert.ok(legend.includes('Failed') && legend.includes('Limit stop'), `The legend reads ${legend.join(', ')}`)
    })

    await ctx.step('pressing the count goes to the first failure', async () => {
      await page.locator('[data-testid="stat-cell"][data-label="Failed"]').click()
      await allShow(ctx, failed[0])
      assert.ok(await previous.isDisabled(), 'Previous should stop at the first failure')
      await quiet(ctx)
      await ctx.screenshot('failures-first')
    })

    await ctx.step('N goes through every failure, across pages not loaded before', async () => {
      const loaded = Number(await table.getAttribute('data-loaded'))
      ctx.info('rows loaded at the start', `${String(loaded)} of ${String(await table.getAttribute('data-total'))}`)
      assert.ok(loaded < failed[failed.length - 1]!, 'The last failure was loaded already, so the walk proves nothing')
      for (const n of failed.slice(1)) {
        await page.keyboard.press('n')
        await allShow(ctx, n)
        if (n === streakFrom) {
          assert.match((await page.getByTestId('detail-streak').textContent()) ?? '', new RegExp(`failed ${String(streak)} times in a row; this is 1 of ${String(streak)}`))
          assert.match((await tableRows(ctx)).find((r) => r.selected)?.cells[5] ?? '', new RegExp(`^failed ${String(streak)} times`))
          // The rows after it say what the agent did next, so they must be in sight.
          const below = await page.evaluate(() => {
            const row = document.querySelector('[data-testid="step-table"] tr[aria-selected="true"]')
            const viewport = row?.closest('[data-slot="table-viewport"]')
            return row && viewport ? (viewport.getBoundingClientRect().bottom - row.getBoundingClientRect().bottom) / row.getBoundingClientRect().height : 0
          })
          assert.ok(below >= 2, `Only ${below.toFixed(1)} rows show under the failure`)
          await quiet(ctx)
          await ctx.screenshot('failures-in-a-row')
        }
      }
      assert.ok(await next.isDisabled(), 'Next should stop at the last failure')
      await page.keyboard.press('n')
      await allShow(ctx, failed[failed.length - 1]!)
      await quiet(ctx)
      await ctx.screenshot('failures-last')
    })

    await ctx.step('the Previous button and P go back', async () => {
      await previous.click()
      await allShow(ctx, failed[failed.length - 2]!)
      await page.keyboard.press('p')
      await allShow(ctx, failed[failed.length - 3]!)
    })

    await ctx.step('Failed only lists the failed steps of the whole run, with their numbers, and goes off again', async () => {
      const selected = (await stateWhen(ctx, 'the river lost its selection', (s) => s.selectedSequence !== null)).selectedSequence
      await only.click()
      await page.locator('[data-testid="step-table"][data-failed-only="true"]').waitFor()
      await page.waitForFunction((want) => document.querySelectorAll('[data-testid="step-table"] tr[data-tone="error"]').length === want, failed.length)
      const rows: TableRow[] = await tableRows(ctx)
      assert.deepEqual(rows.map((r) => r.cells[0]), failed.map(number))
      assert.equal(rows.find((r) => r.selected)?.cells[0], number(selected ?? 0), 'The switch lost the selection')
      await quiet(ctx)
      await ctx.screenshot('failures-only')
      // The switch still has the focus; the keys must work from there.
      await page.keyboard.press('n')
      await allShow(ctx, failed[failed.length - 2]!)
      await page.keyboard.press('p')
      await allShow(ctx, selected ?? 0)
      await only.click()
      await page.locator('[data-testid="step-table"][data-failed-only="false"]').waitFor()
      await page.waitForFunction((want) => document.querySelector<HTMLElement>('[data-testid="step-table"]')?.dataset['total'] === want, await table.getAttribute('data-total'))
      await allShow(ctx, selected ?? 0)
      assert.ok(Number(await table.getAttribute('data-total')) >= steps)
    })

    await ctx.step('the keys are letters while the search box is open', async () => {
      const before = (await riverPage(ctx)).state?.selectedSequence
      await page.keyboard.press('Control+k')
      const box = page.getByRole('dialog').locator('input').first()
      await box.waitFor()
      await box.pressSequentially('np')
      assert.equal(await box.inputValue(), 'np')
      assert.equal((await riverPage(ctx)).state?.selectedSequence, before)
      await page.keyboard.press('Escape')
    })
  },
})
