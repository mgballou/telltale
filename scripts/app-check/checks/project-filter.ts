/// <reference lib="dom" />
// `project-filter`: the Index's hidden sources and a search filter on the largest project. Run it
// on your logs, or with `--spec-dataset` for the fixed fictional runs. Either needs two source
// labels or more, and a run that used Bash. It prints counts, never a source label.
import { strict as assert } from 'node:assert'
import { prepare, settled, until } from '../../app-check-m2/index.ts'
import { defineCheck } from '../check-api.ts'
import type { CheckContext } from '../check-api.ts'
import { openProject } from './project-shell.ts'

const boxes = (ctx: CheckContext) => ctx.page.getByTestId('rail-source').getByRole('checkbox')

/** Checks the first `keep` source boxes on the Index and unchecks the rest; returns how many there are. */
export async function keepSources(ctx: CheckContext, keep: number): Promise<number> {
  await boxes(ctx).first().waitFor()
  const total = await boxes(ctx).count()
  for (let i = 0; i < total; i += 1) {
    const box = boxes(ctx).nth(i)
    if ((await box.getAttribute('aria-checked') === 'true') !== i < keep) await box.click()
  }
  await settled(ctx, ctx.timeoutSeconds)
  return total
}

/** Adds the search palette's `tool: Bash` filter, which shows the Index. */
export async function addBashFilter(ctx: CheckContext): Promise<void> {
  await ctx.page.getByTestId('topbar-search').click()
  await ctx.page.getByTestId('search-palette-input').fill('Bash')
  await ctx.page.getByRole('option', { name: /^Bash/ }).first().click()
  await ctx.page.getByTestId('filter-chip').filter({ hasText: 'tool: Bash' }).waitFor()
  await settled(ctx, ctx.timeoutSeconds)
}

/** Waits for the line to count `shown` of `total` sources. */
export async function sourceLine(ctx: CheckContext, shown: number, total: number): Promise<void> {
  const text = await ctx.page.getByTestId('filter-sources').innerText()
  assert.ok(text.startsWith(`${String(shown)} of ${String(total)} sources`), 'The line counts other sources')
  if (shown === 0) assert.match(text, / · all hidden$/)
}

/** The strip, the table, the galaxy and the trend chart on one run count; returns shown and all runs. */
async function sameCount(ctx: CheckContext): Promise<{ visible: number; expected: number }> {
  const { page } = ctx
  const counts = await until(ctx, 'one run count in the strip, table and galaxy', ctx.timeoutSeconds, async () => {
    const now = await page.evaluate(() => {
      const state = document.querySelector<HTMLElement>('[data-testid="galaxy-field"][data-mode="project"]')?.dataset['state']
      const { visibleExpected = -1, expected = -1, dots = -1 } = JSON.parse(state ?? '{}') as { visibleExpected?: number; expected?: number; dots?: number }
      const strip = document.querySelector('[data-testid="stat-cell"][data-label="RUNS"] [data-slot="value"]')?.textContent ?? ''
      const rows = Number(document.querySelector('[aria-label="Runs"] [aria-rowcount]')?.getAttribute('aria-rowcount')) - 1
      return { visible: visibleExpected, expected, dots, strip: Number(strip.replaceAll(',', '')), rows }
    })
    // Hidden runs stay as gray ghosts, so every run still has a dot.
    return now.visible === now.strip && now.visible === now.rows && now.dots === now.expected ? now : undefined
  })
  await page.getByRole('tab', { name: 'Trends' }).click()
  await until(ctx, 'the same count in the RUNS chart', ctx.timeoutSeconds, async () => {
    const state = await page.getByTestId('trend-runs').getByTestId('dot-chart').getAttribute('data-state')
    const { columns = [] } = JSON.parse(state ?? '{}') as { columns?: { value: number }[] }
    return columns.length > 0 && columns.reduce((n, c) => n + c.value, 0) === counts.visible ? true : undefined
  })
  await page.getByRole('tab', { name: 'Totals & runs' }).click()
  return counts
}

async function backToIndex(ctx: CheckContext): Promise<void> {
  await ctx.page.keyboard.press('Escape')
  await ctx.page.getByTestId('screen-index').waitFor()
}

export default defineCheck({
  description: 'Carry hidden sources and a search filter from the Index into the largest project',
  flags: ['--spec-dataset'],
  prepare,
  async run(ctx) {
    const { page } = ctx
    let total = 0
    await ctx.step('one source on show', async () => {
      await settled(ctx, ctx.timeoutSeconds)
      total = await keepSources(ctx, 1)
      assert.ok(total > 1, 'This check needs two source labels or more')
      await openProject(ctx, 'double-click')
      await sourceLine(ctx, 1, total)
      const { visible, expected } = await sameCount(ctx)
      assert.ok(visible < expected, 'Hiding every other source hid no run')
      ctx.info('one source', `${String(visible)} of ${String(expected)} runs`)
      await ctx.screenshot('project-filter')
    })
    await ctx.step('back on the Index the boxes hold, and checking them clears the line', async () => {
      await backToIndex(ctx)
      assert.equal(await page.locator('[data-testid="rail-source"] [aria-checked="false"]').count(), total - 1)
      await keepSources(ctx, total)
      await openProject(ctx, 'double-click')
      assert.equal(await page.getByTestId('filter-bar').count(), 0)
      const { visible, expected } = await sameCount(ctx)
      assert.equal(visible, expected)
      await backToIndex(ctx)
    })
    await ctx.step('a search filter carries too', async () => {
      await addBashFilter(ctx)
      await openProject(ctx, 'double-click')
      await sourceLine(ctx, total, total)
      const { visible, expected } = await sameCount(ctx)
      ctx.info('tool: Bash', `${String(visible)} of ${String(expected)} runs`)
      await page.getByTestId('filter-reset').getByRole('button').click()
      await page.getByTestId('filter-bar').waitFor({ state: 'detached' })
      const all = await sameCount(ctx)
      assert.equal(all.visible, all.expected)
      await backToIndex(ctx)
    })
    await ctx.step('no source on show', async () => {
      // With every run faded the Index has no galaxy to open, so the project's address opens it.
      await openProject(ctx, 'double-click')
      const project = await page.evaluate(() => location.hash)
      await backToIndex(ctx)
      await keepSources(ctx, 0)
      await page.evaluate((hash) => { location.hash = hash }, project)
      await page.getByTestId('screen-project').getByText('No runs match active filters').first().waitFor()
      await sourceLine(ctx, 0, total)
      assert.equal((await sameCount(ctx)).visible, 0)
      assert.equal(await page.getByRole('alert').count(), 0)
    })
  },
})
