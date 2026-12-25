/// <reference lib="dom" />
// `compare-all`: Compare across every project, from one project's comparison. It needs what
// `compare-galaxies` needs, and prints counts only.
import { strict as assert } from 'node:assert'
import { prepare, settled } from '../../app-check-m2/index.ts'
import { defineCheck } from '../check-api.ts'
import { comparePage, noBrokenFigure } from './compare-filter.ts'
import { openWeeks } from './compare-galaxies.ts'

export default defineCheck({
  description: 'Switch a project’s comparison to all projects',
  flags: ['--spec-dataset'],
  prepare,
  async run(ctx) {
    const { page } = ctx
    await ctx.step('one project, then all of them over the same periods', async () => {
      await settled(ctx, ctx.timeoutSeconds)
      await openWeeks(ctx)
      const one = await comparePage(ctx, 0, 0)
      assert.equal(one.projects, 1)
      const periods = await page.evaluate(() => location.hash.split('?')[1])
      await page.getByRole('button', { name: 'Compare all projects' }).click()
      await page.getByRole('heading', { level: 1, name: /^All projects · .+ vs .+/ }).waitFor()
      assert.equal(await page.evaluate(() => location.hash), `#/compare?${periods ?? ''}`)
      const crumbs = await page.getByTestId('topbar-breadcrumb').innerText()
      assert.deepEqual(crumbs.split(/\s*›\s*/).map((s) => s.trim()), ['All projects', 'Compare periods'])
      await page.waitForFunction((runs) => {
        const reply = (performance.getEntriesByName('runs:compare-page').at(-1) as PerformanceMark | undefined)?.detail as { runsA: number; runsB: number } | undefined
        return reply !== undefined && reply.runsA + reply.runsB >= runs
      }, one.runsA + one.runsB)
      const all = await comparePage(ctx, 0, 0)
      const galaxies = await page.locator('[data-testid="galaxy-field"][data-mode="compareSnapshot"]').evaluateAll((els) =>
        els.map((el) => (JSON.parse((el as HTMLElement).dataset['state'] ?? '{}') as { galaxies: number }).galaxies))
      assert.deepEqual(galaxies, [all.projects, all.projects], 'A card leaves a project out')
      ctx.info('all projects', `${String(all.projects)} projects, ${String(all.runsA)} and ${String(all.runsB)} runs`)
      await noBrokenFigure(ctx)
      await ctx.screenshot('compare-all')
    })
  },
})
