/// <reference lib="dom" />
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { isRecord, seedWarmProfile, SNAPSHOT, str } from '../../app-check-m1/scan.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck({
  description: 'Open a project comparison by address and check the two-step period picker',
  prepare: profile => { seedWarmProfile(profile, ['--warm']) },
  async run(ctx) {
    const { page } = ctx
    const project = await ctx.step('Open a project comparison from the saved scan', async () => {
      const snapshot: unknown = JSON.parse(readFileSync(join(ctx.profile, 'data', SNAPSHOT), 'utf8'))
      const entry: unknown = isRecord(snapshot) && Array.isArray(snapshot['entries']) ? snapshot['entries'][0] : null
      if (!isRecord(entry) || !str(entry['projectId'])) throw new Error('Need a scanned project')
      const id = str(entry['projectId'])
      await page.evaluate(key => { location.hash = '#/compare/' + encodeURIComponent(key) }, id)
      const nav = page.getByRole('navigation', { name: 'Breadcrumb' })
      await nav.getByRole('button').nth(1).waitFor()
      const labels = await nav.locator('li:not([aria-hidden])').allTextContents()
      const name = labels[1]
      if (labels.length !== 3 || labels[0] !== 'All projects' || !name || labels[2] !== 'Compare periods') throw new Error('Incorrect breadcrumbs')
      const tabs = page.getByTestId('topbar-range')
      if (!await tabs.isVisible() || await tabs.getAttribute('data-active') !== 'false') throw new Error('Range tabs should be dimmed')
      if (!(await page.locator('h1').innerText()).startsWith(name + ' · ')) throw new Error('Missing project heading')
      return id
    })
    for (const days of [14, 30, 7]) {
      await ctx.step('Compare the last ' + String(days) + ' days', async () => {
        await page.getByRole('button', { name: /^Period B/ }).click()
        await page.getByText('Last ' + String(days) + 'd').click()
        await page.getByText('Select window to compare to').waitFor()
        await page.getByRole('button', { name: 'Apply' }).click()
        await page.waitForFunction(n => {
          const query = new URLSearchParams(location.hash.split('?')[1])
          const today = new Date()
          const boundary = (offset: number) =>
            new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset)
          const end = boundary(1)
          const start = boundary(1 - n)
          const previous = boundary(1 - 2 * n)
          return query.get('a') === [previous.getTime(), start.getTime()].join(',') &&
            query.get('b') === [start.getTime(), end.getTime()].join(',')
        }, days)
        await page.locator('td[data-polarity]').first().waitFor()
        const [a, b] = await page.locator('thead th').evaluateAll(cells => cells.slice(1, 3).map(cell => cell.textContent))
        if (!a || !b || !(await page.locator('h1').innerText()).endsWith(a + ' vs ' + b)) throw new Error('Incorrect period heading')
      })
    }
    await ctx.step('Return to Project', async () => {
      await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('button').nth(1).click()
      await page.waitForFunction(key => location.hash === '#/project/' + encodeURIComponent(key), project)
    })
  },
})
