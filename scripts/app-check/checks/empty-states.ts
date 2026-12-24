import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { pickAndAdd } from '../../app-check-m1/sources-edit.ts'
import { ROOT_OF } from '../../app-check-m2/corpus.ts'
import index, { pickRange, prepare, settled } from '../../app-check-m2/index.ts'
import { sessionOf, sessionText } from '../../app-check-m2/river.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck({
  description: 'Empty Index and Sources, an older text-only run, hidden sources and a search miss.',
  // Use the same isolated empty list as index --empty. No native discovery switch is required.
  prepare: (profile) => prepare(profile, ['--empty']),
  async run(ctx) {
    const { page } = ctx
    const text = (value: string) => page.getByText(value, { exact: true }).waitFor()
    await ctx.step('the empty Index has zero totals and a zero-run strip', async () => {
      await text('All projects')
      await text('No sources configured — open Sources to add log folders')
      await text('Sources (0)')
      await text('$0.00')
      await text('0 tok')
      await page.waitForFunction(() => {
        const state = document.querySelector('[data-testid="time-strip"]')?.getAttribute('data-state')
        if (!state) return false
        const strip = JSON.parse(state) as { days: number; maxCount: number }
        return strip.days > 0 && strip.maxCount === 0
      })
    })
    await index.run({ ...ctx, args: ['--empty'] })
    const n = 0x3ffc
    await ctx.step('the empty table is visible and Add folder loads a text-only run', async () => {
      await text('No log folders configured yet.')
      await ctx.screenshot('empty-sources')
      const root = join(ctx.profile, 'fixture', ROOT_OF.claude_code)
      const project = join(root, '-fixture-docs')
      mkdirSync(project, { recursive: true })
      writeFileSync(join(project, sessionOf(n) + '.jsonl'), sessionText(n, Date.now() - 7 * 86_400_000, []))
      await pickAndAdd(ctx, root)
      await page.evaluate("window.location.hash = '#/'")
      const screen = await settled(ctx, ctx.timeoutSeconds)
      if (screen.state?.dots !== 1) throw new Error('Expected one fixture dot')
    })
    await ctx.step('an empty day and all sources hidden give different prompts', async () => {
      await pickRange(ctx, '24h')
      await text('No runs match active filters')
      await pickRange(ctx, 'All')
      await page.getByTestId('galaxy-prompt').waitFor({ state: 'hidden' })
      const box = page.getByTestId('rail-source').getByRole('checkbox')
      await box.click()
      await text('showing 0 of 1 sources · all hidden')
      await page.getByRole('button', { name: 'Reset' }).click()
      await page.getByTestId('galaxy-prompt').waitFor({ state: 'hidden' })
      if (!(await box.isChecked())) throw new Error('Reset left the source unchecked')
    })
    await ctx.step('the search miss repeats the query', async () => {
      await page.keyboard.press('Control+k')
      await page.getByTestId('search-palette-input').fill('zznomatch')
      await text("No matching runs, files, or tools for 'zznomatch'")
      await page.keyboard.press('Escape')
    })
    await ctx.step('the river and steps explain a text-only run', async () => {
      await page.evaluate((id) => { window.location.hash = '#/run/' + encodeURIComponent(id) }, 'claude_code:' + sessionOf(n))
      for (const slot of ['record-river-slot', 'step-table']) {
        await page.getByTestId(slot).getByText('No tool calls recorded in this run').waitFor()
      }
    })
  },
})
