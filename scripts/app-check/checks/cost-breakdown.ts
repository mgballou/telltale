import { strict as assert } from 'node:assert'

import { prepareCorpusProfile } from '../../app-check-m2/corpus-check.ts'
import { detailOf, quiet, stateWhen } from '../../app-check-m2/record-ui.ts'
import { defineCheck } from '../check-api.ts'
import { openProject } from './project-shell.ts'

const cents = (text: string): number => {
  const amount = /\$([\d,.]+)/.exec(text)?.[1]
  if (amount === undefined) throw new Error('A priced row needs a dollar amount')
  return Math.round(Number(amount.replaceAll(',', '')) * 100)
}

export default defineCheck({
  description: 'Follow the costliest run in a fictional project to the costliest step',
  prepare: (profile) => { prepareCorpusProfile(profile, ['--spec-dataset']) },
  async run(ctx) {
    const { page } = ctx
    const project = page.getByRole('region', { name: 'Cost breakdown', exact: true })
    await ctx.step('open Project and read its cost breakdown', async () => {
      await openProject(ctx, 'double-click')
      await project.getByRole('region', { name: 'By usage kind' }).getByText('Cache reads', { exact: true }).waitFor()
      const total = await page.getByLabel('Project details').getByTestId('stat-cell')
        .filter({ hasText: 'EST.' }).locator('[data-slot="value"]').innerText()
      for (const name of ['By usage kind', 'Cost by model']) {
        const rows = await project.getByRole('region', { name, exact: true })
          .locator('li > span').filter({ hasText: 'Est.' }).allTextContents()
        assert.equal(rows.reduce((sum, row) => sum + cents(row), 0), cents(total), name)
      }
      await page.getByTestId('project-range').hover()
      await ctx.screenshot('project-cost-breakdown')
    })

    let sequence = 0
    await ctx.step('open the costliest run and identify its costliest step', async () => {
      await project.getByRole('region', { name: 'Costliest runs' }).getByRole('button').first().click()
      await page.getByRole('button', { name: 'Cost breakdown', exact: true }).click()
      const ranked = page.getByRole('region', { name: 'Costliest steps' })
      const most = ranked.getByRole('button').first()
      await most.waitFor()
      const text = await most.innerText()
      sequence = Number(/^Step (\d+)/.exec(text)?.[1] ?? 0)
      assert.ok(sequence > 0, 'A costliest step must identify its step number')
      await most.scrollIntoViewIfNeeded()
      await quiet(ctx)
      await ctx.screenshot('record-cost-breakdown')
    })

    await ctx.step('select the step in the table, River and detail', async () => {
      await page.getByRole('region', { name: 'Costliest steps' }).getByRole('button').first().click()
      const river = await stateWhen(ctx, 'the River selected another step', (state) => state.selectedSequence === sequence)
      assert.ok(river.selected)
      const selected = page.getByTestId('step-table').locator('tr[aria-selected="true"]')
      await selected.waitFor()
      assert.equal(await selected.getAttribute('data-row-id'), river.selected)
      const detail = await detailOf(ctx, river.selected)
      assert.ok(detail.heading.startsWith(`Step ${sequence.toLocaleString('en-US')} `))
    })
  },
})
