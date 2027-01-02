/// <reference lib="dom" />
// `goals`: the Project drawer's "Did it ship?" tab over made-up logs, by mouse and by keys.
//
//   node scripts/app-check.mjs goals
//   node scripts/app-check.mjs goals --record-use
//
// The profile holds 28 goals: two refused, six with no review, twenty approved or merged and never
// used. The check opens the tab, finds the refused ones on top, opens each and reads the same answer
// on its page, and comes back with Escape and with Back to the same tab, groups and scroll. It then
// sorts and scrolls the runs table, goes through a run to "Did it ship?" and comes back both ways to
// the same order, scroll and row. Last it opens a run whose log has no token usage, which must not
// read 0.

import { strict as assert } from 'node:assert'

import type { Locator } from 'playwright-core'

import { pickRange } from '../../app-check-m2/index.ts'
import { defineCheck } from '../check-api.ts'
import type { CheckContext } from '../check-api.ts'
import { prepareWith } from './delivery.ts'
import { openProject } from './project-shell.ts'

const TIMINGS = 5

async function checkRecordedUse(ctx: CheckContext): Promise<void> {
  const { page } = ctx
  const list = page.getByRole('region', { name: 'Work by outcome' })
  const rows = list.locator('tr[data-row-id]:not([data-row-id^="group "])')
  const counts = page.getByTestId('goals-counts')
  const answer = page.getByTestId('delivery-answer')

  await ctx.step('record a use and return to the same project with only its own work', async () => {
    await openProject(ctx, 'double-click')
    await page.getByRole('tab', { name: 'Did it ship?', exact: true }).click()
    await counts.filter({ hasText: '1 goal: 0 not shipped, 1 unknown, 0 shipped' }).waitFor()
    const row = rows.filter({ hasText: 'Sort the shipment list.' })
    const id = await row.getAttribute('data-row-id')
    assert.equal(id, 'bcd123456')
    await row.click()
    await answer.filter({ hasText: 'Unknown' }).waitFor()
    const where = page.getByRole('combobox', { name: /^Where/ })
    const use = where.getByRole('option', { name: /Open the sorted shipment list/ })
    await where.selectOption({ label: await use.innerText() })
    await page.getByRole('button', { name: 'Record it', exact: true }).click()
    await answer.filter({ hasText: 'Shipped' }).waitFor()
    await page.keyboard.press('Escape')
    await counts.filter({ hasText: '1 goal: 0 not shipped, 0 unknown, 1 shipped' }).waitFor()
    const shipped = list.locator('tr[data-row-id="group shipped"]')
    if (await shipped.getAttribute('aria-expanded') === 'false') await shipped.click()
    await row.waitFor()
    assert.deepEqual(await rows.evaluateAll((all) => all.map((el) => el.getAttribute('data-row-id'))), [id])
    await ctx.screenshot('goals-recorded-use')
  })
}

export default defineCheck({
  description: 'List a project\'s work by whether it shipped, open a refused goal and come back',
  flags: ['--record-use'],
  prepare: (profile, args) => { prepareWith(profile, args.includes('--record-use') ? '--shared-checkout' : '--list') },
  async run(ctx: CheckContext) {
    if (ctx.args.includes('--record-use')) return checkRecordedUse(ctx)
    const { page } = ctx
    const tab = page.getByRole('tab', { name: 'Did it ship?', exact: true })
    const list = page.getByRole('region', { name: 'Work by outcome' })
    const rows = list.locator('tr[data-row-id]:not([data-row-id^="group "])')
    const group = (id: string): Locator => list.locator(`tr[data-row-id="group ${id}"]`)
    const answer = page.getByTestId('delivery-answer')
    const listed = async (): Promise<void> => {
      await page.locator('[data-testid="goals-tab"][data-state="list"]').waitFor()
      await rows.first().waitFor()
    }
    const scrollTop = (): Promise<number> => list.locator('[data-slot="table-viewport"]').evaluate((el) => el.scrollTop)
    const text = async (el: Locator): Promise<string> => (await el.textContent() ?? '').replaceAll(/\s+/g, ' ').trim()
    /** Opens a row and checks that its page gives the same answer, reason and next step. */
    const openAndCompare = async (row: Locator): Promise<void> => {
      const shown = await text(row)
      const why = await row.locator('[title$="."]').first().evaluate((el) => el.closest('tr')?.querySelectorAll('[title]')[1]?.getAttribute('title') ?? '')
      await row.click()
      await answer.waitFor()
      const status = (await text(answer)).replace(/^\S\s*/, '')
      assert.ok(shown.includes(status), `The row reads "${shown}", its page ${status}`)
      assert.equal(await text(page.getByTestId('delivery-why')), why, 'The page gives another reason than the row')
      const next = await text(page.getByTestId('delivery-next'))
      assert.ok(shown.includes(next.replace(/\.$/, '').split('. ').at(-1)?.split(', ')[0] ?? next), `The row reads "${shown}", its page ${next}`)
      ctx.info(status, why)
    }

    await ctx.step('the tab lists the refused work first', async () => {
      await openProject(ctx, 'double-click')
      await tab.click()
      await listed()
      assert.equal(await text(page.getByTestId('goals-counts')), '28 goals: 2 not shipped, 26 unknown, 0 shipped')
      assert.equal(await rows.count(), 2, 'Only the refused goals should show at first')
      for (const row of await rows.all()) assert.match(await text(row), /Not shipped · no correction.*Next: Correct attempt 1/)
      await ctx.screenshot('goals-refused-first')
    })

    await ctx.step('the refused rows fit the drawer at its least width', async () => {
      const full = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
      await page.setViewportSize({ width: 960, height: full.height })
      await page.waitForFunction(() => document.querySelector('[aria-label="Project details"]')?.getBoundingClientRect().width === 480)
      await page.waitForTimeout(200)
      await ctx.screenshot('goals-narrow')
      // What was asked can be any length. The answer, the next step and the figures must fit.
      const cut = await rows.evaluateAll((all) => all.flatMap((row) => [...row.querySelectorAll<HTMLElement>('.truncate')].slice(1).filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent)))
      await page.setViewportSize(full)
      assert.deepEqual(cut, [], 'Cut off at 480 px')
    })

    await ctx.step('time from the click on the tab to the list', async () => {
      for (let i = 1; i <= TIMINGS; i += 1) {
        await page.getByRole('tab', { name: 'Trends' }).click()
        await page.evaluate(() => { performance.clearMarks('runs:goals-page'); performance.clearMarks('check:tab') })
        await tab.evaluate((el) => { el.addEventListener('mousedown', () => { performance.mark('check:tab') }, { once: true, capture: true }) })
        await tab.click()
        const taken = await page.waitForFunction(() => {
          const [from, to] = ['check:tab', 'runs:goals-page'].map((name) => performance.getEntriesByName(name).at(-1))
          return from && to ? { ms: to.startTime - from.startTime } : null
        })
        ctx.timing(`click to list ${String(i)}`, Math.round((await taken.jsonValue())?.ms ?? NaN))
      }
      await listed()
    })

    await ctx.step('a refused goal opens the page that says why, and Escape comes back', async () => {
      await openAndCompare(rows.filter({ hasText: 'Add a retry to the upload step' }))
      assert.match(await text(answer), /Not shipped/)
      assert.match(await text(page.getByTestId('delivery-why')), /A review asked for changes to attempt 1/)
      await ctx.screenshot('goals-opened')
      await page.keyboard.press('Escape')
      await listed()
      assert.equal(await tab.getAttribute('aria-selected'), 'true')
    })

    await ctx.step('one of two pull requests from a single run opens on its own answer', async () => {
      const row = rows.filter({ hasText: 'Split the upload page' })
      await openAndCompare(row)
      assert.match(await page.evaluate(() => decodeURIComponent(location.hash)), /pr=https:\/\/github\.com\/example-org\/example-app\/pull\/182$/)
      // To the run behind it and back: the page keeps the pull request and the way to the list.
      await page.getByTestId('delivery-broken').getByRole('button').click()
      await page.getByTestId('screen-record').waitFor()
      await page.keyboard.press('Escape')
      await answer.waitFor()
      assert.match(await text(answer), /Not shipped/)
      await page.keyboard.press('Escape')
      await listed()
    })

    await ctx.step('a group opens, and Back returns to the same scroll', async () => {
      await group('unknown-use').click()
      const viewport = list.locator('[data-slot="table-viewport"]')
      await viewport.hover()
      await page.mouse.wheel(0, 700)
      await page.waitForFunction(() => (document.querySelector('[aria-label="Work by outcome"] [data-slot="table-viewport"]')?.scrollTop ?? 0) >= 400)
      await page.waitForTimeout(300)
      const [before, middle] = [await scrollTop(), await viewport.boundingBox()]
      await ctx.screenshot('goals-unknown-open')
      assert.ok(middle !== null)
      const id = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('tr')?.dataset['rowId'] ?? '', { x: middle.x + 80, y: middle.y + middle.height / 2 })
      await openAndCompare(list.locator(`tr[data-row-id="${id}"]`))
      await page.goBack()
      await listed()
      await page.waitForFunction((top) => Math.abs((document.querySelector('[aria-label="Work by outcome"] [data-slot="table-viewport"]')?.scrollTop ?? 0) - top) <= 1, before)
      assert.equal(await list.locator('tr[data-selected="true"]').getAttribute('data-row-id'), id, 'Another row is marked')
      ctx.info('scroll', `${String(before)} before, ${String(await scrollTop())} after`)
    })

    await ctx.step('the runs table keeps its place through a run and “Did it ship?”', async () => {
      await page.getByRole('tab', { name: 'Totals & runs' }).click()
      const runs = page.getByRole('region', { name: 'Runs' })
      const viewport = runs.locator('[data-slot="table-viewport"]')
      const title = runs.getByRole('columnheader', { name: /^TITLE/ })
      const place = async () => ({ sort: await title.getAttribute('aria-sort'), scroll: await viewport.evaluate((el) => el.scrollTop) })
      await title.getByRole('button').click()
      await viewport.hover()
      await page.mouse.wheel(0, 150)
      await page.waitForFunction(() => (document.querySelector('[aria-label="Runs"] [data-slot="table-viewport"]')?.scrollTop ?? 0) > 0)
      await page.waitForTimeout(300)
      // A row in view, so that the click itself does not scroll the table.
      const box = await viewport.boundingBox()
      assert.ok(box !== null)
      const at = { x: box.x + 80, y: box.y + box.height / 2 }
      const id = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('tr')?.dataset['rowId'] ?? '', at)
      assert.notEqual(id, '', 'No row in the middle of the table')
      for (const way of ['Back', 'Escape'] as const) {
        const before = await place()
        assert.ok(before.sort === 'ascending' && before.scroll > 0, `The table did not sort and scroll: ${JSON.stringify(before)}`)
        await ctx.screenshot(`runs-before-${way.toLowerCase()}`)
        await page.mouse.click(at.x, at.y)
        await page.locator('[data-testid="screen-record"][data-state="view"]').waitFor()
        await page.getByRole('button', { name: 'Did it ship?' }).click()
        await answer.waitFor()
        for (const screen of ['screen-record', 'screen-project']) {
          if (way === 'Back') await page.goBack()
          else await page.keyboard.press('Escape')
          await page.getByTestId(screen).waitFor()
        }
        await runs.locator('tr[data-row-id]').first().waitFor()
        await page.waitForTimeout(300)
        await ctx.screenshot(`runs-after-${way.toLowerCase()}`)
        const after = await place()
        ctx.info(`${way}: sort, scroll`, `${String(before.sort)}, ${String(before.scroll)} before; ${String(after.sort)}, ${String(after.scroll)} after`)
        assert.deepEqual(after, before)
        assert.equal(await runs.locator('tr[aria-selected="true"]').getAttribute('data-row-id'), id, 'Another row is marked')
      }
    })

    await ctx.step('a run with no usage in its log reads unmeasured, not 0', async () => {
      await page.getByRole('region', { name: 'Runs' }).locator('tr[data-row-id]').filter({ hasText: 'Add a CSV export' }).filter({ hasText: '—' }).click()
      await page.locator('[data-testid="screen-record"][data-state="view"]').waitFor()
      await ctx.screenshot('run-without-usage')
      assert.equal(await text(page.locator('[data-testid="record-hero"] [data-field="tokens"]')), 'tokens unmeasured')
      await page.locator('[data-testid="stat-cell"][data-label="Command"]').hover()
      await page.getByRole('tooltip').filter({ hasText: 'tokens unmeasured' }).waitFor()
      await ctx.screenshot('run-without-usage-tooltip')
      await page.keyboard.press('Escape')
      await tab.click()
      await listed()
    })

    await ctx.step('the keyboard closes a group and opens a goal', async () => {
      await list.getByRole('grid').focus()
      await page.keyboard.press('Home')
      await page.keyboard.press('Enter')
      assert.equal(await group('not-shipped').getAttribute('aria-expanded'), 'false')
      await page.keyboard.press('Enter')
      assert.equal(await group('not-shipped').getAttribute('aria-expanded'), 'true')
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Enter')
      await answer.waitFor()
      assert.match(await text(answer), /Not shipped/)
      await page.keyboard.press('Escape')
      await listed()
    })

    await ctx.step('a range with no work says so', async () => {
      await pickRange(ctx, '24h')
      await page.locator('[data-testid="goals-tab"][data-state="empty"]').waitFor()
      assert.equal(await text(page.getByTestId('goals-counts')), 'No run in this time range worked on a pull request or a commit. Older work may show under All.')
      await ctx.screenshot('goals-empty-range')
    })
  },
})
