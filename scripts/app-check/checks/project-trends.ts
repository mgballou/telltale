/// <reference lib="dom" />
// `project-trends`: the largest project's Trends tab against the reply it drew. Run it on your
// logs, or with `--corpus` for generated runs that end today; either needs runs in the last 30 days.
import { strict as assert } from 'node:assert'
import { pickRange, prepare } from '../../app-check-m2/index.ts'
import { assertNoPlanText } from '../../app-check-m2/plan-text.ts'
import { defineCheck } from '../check-api.ts'
import type { CheckContext } from '../check-api.ts'
import { openProject } from './project-shell.ts'

const METRICS = ['runs', 'tokens', 'activeHours'] as const
const GRAYS = ['#D4D8E0', '#9AA1AD', '#6B7280', '#4B5260']
const DRAW_BUDGET_MS = 0.5

/** What the check reads of `DotChartState` (`dot-chart.tsx`, which this package cannot load). */
export interface ChartState {
  per: number
  columns: { start: number; x: number; value: number; dots: number }[]
  colors: string[]
  highest: number
  plotTop: number
  crosshairX: number | null
  crosshairMs: number
}

export interface TrendsPage {
  granularity: string
  splitBy: string
  range: string
  buckets: { start: number; runs: number; tokens: number; active: number; runIds: number }[]
}

const asks = (ctx: CheckContext) => ctx.page.evaluate(() => performance.getEntriesByName('runs:trends-ask').length)
const text = (ctx: CheckContext) => ctx.page.getByTestId('trend-readout').innerText()
const chart = (ctx: CheckContext, metric: string) => ctx.page.getByTestId(`trend-${metric}`).getByTestId('dot-chart')
const states = (ctx: CheckContext) =>
  Promise.all(METRICS.map(async (m) => JSON.parse(await chart(ctx, m).getAttribute('data-state') ?? '{}') as ChartState))

/** Every column stands for its own chart's figure in the reply. Two charts may still draw the same shape. */
export function assertOwnFigures(page: Pick<TrendsPage, 'buckets'>, charts: readonly Pick<ChartState, 'per' | 'columns'>[]): void {
  assert.deepEqual(charts.map((c) => c.columns.map((x) => x.value)), [page.buckets.map((b) => b.runs), page.buckets.map((b) => b.tokens), page.buckets.map((b) => b.active)])
  for (const [i, c] of charts.entries()) {
    assert.deepEqual(c.columns.map((x) => x.dots), c.columns.map((x) => Math.ceil(x.value / c.per)), `The ${METRICS[i] ?? ''} dots do not stand for its figures`)
  }
}

/** The reply on show, once all three charts have drawn it. */
async function drawn(ctx: CheckContext, granularity: string, splitBy: string): Promise<{ page: TrendsPage; charts: ChartState[] }> {
  await ctx.page.waitForFunction(([g, s]) => {
    const page = (performance.getEntriesByName('runs:trends-page').at(-1) as PerformanceMark | undefined)?.detail as TrendsPage | undefined
    if (page === undefined || page.granularity !== g || page.splitBy !== s || page.range !== '30d') return false
    const boxes = [...document.querySelectorAll<HTMLElement>('[data-testid="dot-chart"]')]
    return boxes.length === 3 && boxes.every((box) => {
      const { columns } = JSON.parse(box.dataset['state'] ?? '{"columns":[]}') as { columns: { start: number }[] }
      return columns.length === page.buckets.length && columns.every((c, i) => c.start === page.buckets[i]?.start)
    })
  }, [granularity, splitBy])
  // The last draw's figures reach `data-state` a microtask after its frame.
  await ctx.page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
  const page = await ctx.page.evaluate(() => (performance.getEntriesByName('runs:trends-page').at(-1) as PerformanceMark).detail as TrendsPage)
  const charts = await states(ctx)
  assertOwnFigures(page, charts)
  for (const c of charts) assert.ok(c.highest >= c.plotTop, 'A column runs off its chart')
  return { page, charts }
}

export default defineCheck({
  description: 'Match the largest project’s trend charts to getProjectTrends, by day, week, model and source',
  flags: ['--corpus'],
  prepare,
  async run(ctx) {
    const { page } = ctx
    await ctx.step('the Totals tab asks for no trends', async () => {
      await openProject(ctx, 'double-click')
      await pickRange(ctx, '30d')
      await page.getByTestId('project-range').filter({ hasText: '(30d)' }).waitFor()
      assert.equal(await asks(ctx), 0)
    })
    await ctx.step('30 days by model, each chart on its own figures', async () => {
      await page.getByRole('tab', { name: 'Trends' }).click()
      const { page: reply, charts } = await drawn(ctx, 'day', 'model')
      assert.equal(await asks(ctx), 1)
      assert.equal(reply.buckets.length, 30)
      assert.ok(reply.buckets.some((b) => b.runs > 0), 'The project has no runs in the last 30 days')
      ctx.info('dots', charts.map((c) => String(c.columns.reduce((n, x) => n + x.dots, 0))).join(' / '))
    })
    await ctx.step('one crosshair, the day’s figures and its rings', async () => {
      const { page: reply, charts } = await drawn(ctx, 'day', 'model')
      const busiest = reply.buckets.reduce((best, b, i) => (b.runs > (reply.buckets[best]?.runs ?? 0) ? i : best), 0)
      const box = await chart(ctx, 'tokens').boundingBox()
      assert.ok(box !== null)
      await page.mouse.move(box.x + (charts[1]?.columns[busiest]?.x ?? 0), box.y + box.height / 2)
      const rings = reply.buckets[busiest]?.runIds ?? 0
      await page.waitForFunction((n) => {
        const field = document.querySelector<HTMLElement>('[data-testid="galaxy-field"]')
        return (JSON.parse(field?.dataset['state'] ?? '{}') as { matchedRings?: number }).matchedRings === n
      }, rings)
      const after = await states(ctx)
      const lines = new Set(after.map((c) => c.crosshairX))
      assert.ok(lines.size === 1 && !lines.has(null), 'The crosshairs are apart')
      const ms = after.reduce((n, c) => n + c.crosshairMs, 0)
      ctx.timing('crosshair draw, three charts', ms)
      assert.ok(ms <= DRAW_BUDGET_MS, `The crosshair took ${ms.toFixed(2)} ms to draw`)
      assert.match(await text(ctx), / · [\d,]+ runs? · .+ · .+ active · Est\. /)
      await ctx.screenshot('project-trends-day-model')
    })
    await ctx.step('sources are gray', async () => {
      await page.getByRole('combobox', { name: 'Split by' }).click()
      await page.getByRole('option', { name: 'source' }).click()
      const { charts } = await drawn(ctx, 'day', 'source')
      for (const color of charts.flatMap((c) => c.colors)) assert.ok(GRAYS.includes(color), `A source is ${color}`)
      const swatches = await page.getByRole('list', { name: 'Sources' }).locator('li > span:first-child').evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor))
      const rgb = GRAYS.map((g) => `rgb(${[1, 3, 5].map((i) => String(Number.parseInt(g.slice(i, i + 2), 16))).join(', ')})`)
      assert.deepEqual(swatches, rgb.slice(0, swatches.length))
      await ctx.screenshot('project-trends-day-source')
    })
    await ctx.step('weeks, by keyboard', async () => {
      await page.getByRole('tab', { name: 'per week' }).click()
      await drawn(ctx, 'week', 'source')
      assert.deepEqual(await page.getByLabel('Trends', { exact: true }).getByRole('heading').allInnerTexts(), ['RUNS PER WEEK', 'TOKENS PER WEEK', 'ACTIVE HOURS PER WEEK'])
      await chart(ctx, 'runs').focus()
      await page.keyboard.press('ArrowLeft')
      const newest = await text(ctx)
      await page.keyboard.press('ArrowLeft')
      const before = await text(ctx)
      assert.ok(newest.startsWith('Week of ') && before.startsWith('Week of ') && newest !== before, 'The arrow keys did not step a week')
      await assertNoPlanText(page.getByLabel('Project details'))
      await ctx.screenshot('project-trends-week-source')
    })
  },
})
