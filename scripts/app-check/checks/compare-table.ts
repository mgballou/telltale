/// <reference lib="dom" />
import { seedWarmProfile } from '../../app-check-m1/scan.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck({
  description: 'Read both periods and verify comparison rows and change colors',
  prepare: profile => { seedWarmProfile(profile, ['--warm']) },
  async run(ctx) {
    const { page } = ctx
    await ctx.step('Open Compare for all projects', async () => {
      await page.evaluate(() => { location.hash = '#/compare' })
      await page.locator('td[data-polarity]').first().waitFor()
    })
    await ctx.step('Check the five metrics and their colors', async () => {
      const table = page.getByRole('table', { name: 'Compare periods' })
      if (/plan|window 7d/i.test(await table.innerText())) throw new Error('Unexpected plan text')
      const rows = await table.locator('tbody tr').evaluateAll(elements => elements.map(row => {
        const [label, a, b, change] = row.querySelectorAll('th,td')
        if (!label || !a || !b || !change) throw new Error('Missing cell')
        return {
          label: label.textContent, a: a.textContent, b: b.textContent, change: change.textContent,
          polarity: change.getAttribute('data-polarity'), color: getComputedStyle(change).color,
        }
      }))
      const labels = ['runs', 'tokens', 'active', 'est. $', 'waited on you']
      if (rows.length !== labels.length) throw new Error('Expected five rows')
      for (const [i, row] of rows.entries()) {
        ctx.info(row.label, JSON.stringify(row))
        if (row.label !== labels[i] || !row.a || !row.b || !row.change) throw new Error('Unexpected comparison cells')
        const sign = row.label === 'waited on you' ? row.change[0] : ''
        const polarity = sign === '-' ? 'good' : sign === '+' ? 'bad' : 'neutral'
        const colors = { good: 'rgb(74, 222, 128)', bad: 'rgb(248, 113, 113)', neutral: 'rgb(122, 129, 144)' }
        if (row.polarity !== polarity || row.color !== colors[polarity]) throw new Error('Incorrect change color')
      }
      ctx.info('plan text', 'absent')
    })
  },
})
