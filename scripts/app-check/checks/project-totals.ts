/// <reference lib="dom" />
import { strict as assert } from 'node:assert'
import { countText, durationText } from '../../../apps/runs/src/lib/time-format.ts'
import { costText, tokensShort } from '../../../apps/runs/src/lib/usage-format.ts'
import type { ProjectView } from '../../../apps/runs/src/reader/api.ts'
import { prepare } from '../../app-check-m2/index.ts'
import { assertNoPlanText } from '../../app-check-m2/plan-text.ts'
import { defineCheck } from '../check-api.ts'
import { openProject } from './project-shell.ts'

export default defineCheck({
  description: 'Match the largest project’s strip and bars to getProjectView',
  flags: ['--spec-dataset'],
  prepare,
  async run(ctx) {
    await ctx.step('open the largest project', () => openProject(ctx, 'double-click'))
    await ctx.step('compare totals and shares with the reader', async () => {
      const { page } = ctx
      const drawer = page.getByLabel('Project details')
      await assertNoPlanText(drawer)
      const view = await page.evaluate(() => (performance.getEntriesByName('runs:project-page').at(-1) as PerformanceMark).detail as Pick<ProjectView, 'totals' | 'range' | 'window' | 'byModel' | 'byTool'>)
      const caption = await page.getByTestId('project-range').innerText()
      const start = new Date(view.window.start)
      const end = new Date(view.window.end - 1)
      const day = (d: Date, year: boolean) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: year ? 'numeric' : undefined })
      assert.equal(caption, `${day(start, start.getFullYear() !== end.getFullYear())} to ${day(end, true)} (All)`)
      const cells = drawer.getByTestId('stat-cell')
      const labels = await cells.locator('[data-slot="label"]').allTextContents()
      assert.deepEqual(labels, ['EST.', 'RUNS', 'WALL', 'ACTIVE', 'TOKENS'])
      const t = view.totals
      const price = costText(t.costEstimate)
      const noTokens = t.runCount > 0 && t.tokensTotal === 0 && t.costEstimate.kind === 'unmeasured'
      assert.deepEqual(await cells.locator('[data-slot="value"]').allTextContents(), [
        price.value, countText(t.runCount), durationText(t.wallDuration), durationText(t.activeDuration), noTokens ? '—' : tokensShort(t.tokensTotal),
      ])
      assert.deepEqual(await cells.first().locator('[data-slot="note"]').allTextContents(), price.note === null ? [] : [`(${price.note})`])
      const bars = {
        'BY MODEL': view.byModel.map((m) => [`${m.family} ${m.runCount}`, `${m.family}: ${m.sharePercent}%`, m.runCount, 0]),
        'BY TOOL': view.byTool.map((t) => [`${t.category} ${t.sharePercent}%`, `${t.category}: ${t.sharePercent}%`, t.count, 0]),
      }
      for (const [title, expected] of Object.entries(bars)) {
        const segments = drawer.getByLabel(title).getByRole('listitem')
        const actual = await segments.evaluateAll((items) => items.map((el) => [el.textContent, el.getAttribute('aria-label'), Number(getComputedStyle(el).flexGrow), (el as HTMLElement).tabIndex]))
        assert.deepEqual(actual, expected)
        ctx.info(title, `${actual.length} segments`)
      }
    })
  },
})
