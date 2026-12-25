/// <reference lib="dom" />
// `compare-filter`: the Index's hidden sources and a search filter on the largest project's two
// weeks. It needs what `project-filter` and `compare-galaxies` need, and prints counts only.
import { strict as assert } from 'node:assert'
import { prepare, settled, until } from '../../app-check-m2/index.ts'
import { defineCheck } from '../check-api.ts'
import type { CheckContext } from '../check-api.ts'
import { showWeeks } from './compare-galaxies.ts'
import { addBashFilter, keepSources, sourceLine } from './project-filter.ts'
import { openProject } from './project-shell.ts'

export interface ComparePage {
  runsA: number
  runsB: number
  projects: number
  hiddenSources: number
  filters: number
}

/** The reply on show, once both cards, the table and the model bars agree with it. */
export async function comparePage(ctx: CheckContext, hiddenSources: number, filters: number): Promise<ComparePage> {
  return until(ctx, 'both cards, the table and the bars on the reply’s counts', ctx.timeoutSeconds, () => ctx.page.evaluate(([hidden, chips]) => {
    const reply = (performance.getEntriesByName('runs:compare-page').at(-1) as PerformanceMark | undefined)?.detail as ComparePage | undefined
    if (reply === undefined || reply.hiddenSources !== hidden || reply.filters !== chips) return undefined
    const count = (text: string | null | undefined): number => Number((text ?? '').replaceAll(',', '') || NaN)
    const want = [reply.runsA, reply.runsB]
    const same = (got: readonly number[]): boolean => got.length === 2 && got.every((n, i) => n === want[i])
    const cards = [...document.querySelectorAll<HTMLElement>('[data-testid="galaxy-field"][data-mode="compareSnapshot"]')]
    const table = [...document.querySelectorAll('[aria-label="Compare periods"] tbody tr:first-child td')].slice(0, 2)
    const mix = [...document.querySelectorAll('section')].find((s) => s.querySelector('h2')?.textContent === 'MODEL MIX')
    const bars = [...(mix?.querySelectorAll('section') ?? [])].map((bar) =>
      [...bar.querySelectorAll('[role="listitem"], li')].reduce((n, el) => n + Number(getComputedStyle(el).flexGrow), 0))
    const agree = same(cards.map((el) => (JSON.parse(el.dataset['state'] ?? '{}') as { dots?: number }).dots ?? -1))
      && same(table.map((td) => count(td.textContent))) && same(bars)
    return agree ? reply : undefined
  }, [hiddenSources, filters] as const))
}

export async function noBrokenFigure(ctx: CheckContext): Promise<void> {
  assert.equal(await ctx.page.getByRole('alert').count(), 0)
  assert.doesNotMatch(await ctx.page.getByTestId('screen-compare').innerText(), /NaN|Infinity|undefined/)
}

export default defineCheck({
  description: 'Carry hidden sources and a search filter from the Index into Compare',
  flags: ['--spec-dataset'],
  prepare,
  async run(ctx) {
    const { page } = ctx
    let total = 0
    await ctx.step('one source and a filter, by the drawer’s button', async () => {
      await settled(ctx, ctx.timeoutSeconds)
      await openProject(ctx, 'double-click')
      await page.getByRole('button', { name: 'Compare periods' }).click()
      await page.getByTestId('screen-compare').waitFor()
      await showWeeks(ctx)
      const all = await comparePage(ctx, 0, 0)
      assert.equal(await page.getByTestId('filter-bar').count(), 0)
      await page.evaluate(() => { location.hash = '#/' })
      await page.getByTestId('screen-index').waitFor()
      await addBashFilter(ctx)
      total = await keepSources(ctx, 1)
      assert.ok(total > 1, 'This check needs two source labels or more')
      await openProject(ctx, 'double-click')
      await page.getByRole('button', { name: 'Compare periods' }).click()
      await showWeeks(ctx)
      const some = await comparePage(ctx, total - 1, 1)
      await sourceLine(ctx, 1, total)
      await page.getByTestId('filter-chip').filter({ hasText: 'tool: Bash' }).waitFor()
      assert.ok(some.runsA + some.runsB < all.runsA + all.runsB, 'The filters left every run in')
      ctx.info('runs', `${String(some.runsA)} and ${String(some.runsB)}, of ${String(all.runsA)} and ${String(all.runsB)}`)
      await noBrokenFigure(ctx)
      await ctx.screenshot('compare-filter')
    })
    await ctx.step('no source on show', async () => {
      const compare = await page.evaluate(() => location.hash)
      await page.evaluate(() => { location.hash = '#/' })
      await page.getByTestId('screen-index').waitFor()
      await keepSources(ctx, 0)
      await page.evaluate((hash) => { location.hash = hash }, compare)
      const none = await comparePage(ctx, total, 1)
      assert.deepEqual([none.runsA, none.runsB], [0, 0])
      await sourceLine(ctx, 0, total)
      await noBrokenFigure(ctx)
    })
    await ctx.step('Reset brings every run back', async () => {
      await page.getByTestId('filter-reset').getByRole('button').click()
      const all = await comparePage(ctx, 0, 0)
      assert.ok(all.runsA + all.runsB > 0)
      assert.equal(await page.getByTestId('filter-bar').count(), 0)
    })
  },
})
