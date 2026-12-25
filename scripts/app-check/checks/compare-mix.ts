/// <reference lib="dom" />
// `compare-mix`: the five daily charts and the two mix panels of the largest project's two weeks.
import { strict as assert } from 'node:assert'
import { prepare } from '../../app-check-m2/index.ts'
import { defineCheck } from '../check-api.ts'
import { openWeeks } from './compare-galaxies.ts'

const ROWS = ['runs', 'tokens', 'active', 'est. $', 'waited on you']
const TOOLS = ['Read', 'Command', 'Edit', 'Web', 'Other']
const DRAW_BUDGET_MS = 0.1
/** The page's clock steps by about the budget itself, so the figure is the mean of this many draws. */
const DRAWS = 40

/** What the check reads of `SparklineState` (`sparkline.tsx`, which this package cannot load). */
interface Chart {
  points: number
  dots: { x: number }[]
  dashes: number[][]
  bandA: number[]
  bandB: number[]
  edges: number[]
  drawMs: number
}

const px = (span: readonly number[]): string => span.map((x) => x.toFixed(0)).join('–')

export default defineCheck({
  description: 'Match the daily charts’ bands and the model and tool bars to the two periods',
  flags: ['--spec-dataset'],
  prepare,
  async run(ctx) {
    const { page } = ctx
    const charts = page.getByTestId('sparkline')
    await ctx.step('five charts with both periods shaded', async () => {
      await openWeeks(ctx)
      assert.equal(await charts.count(), ROWS.length)
      const drawn = await charts.evaluateAll(async (els, count) => {
        const read = (el: Element) => JSON.parse((el as HTMLElement).dataset['state'] ?? '{}') as Chart
        const first = els.map((el) => ({ chart: read(el), width: el.clientWidth, ms: 0 }))
        for (let n = 1; n <= count; n += 1) {
          // As a window resize does, a new width makes all five draw again in one frame.
          for (const [i, el] of els.entries()) (el as HTMLElement).style.width = `${String((first[i]?.width ?? 0) - (n % 2))}px`
          await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
          for (const [i, el] of els.entries()) {
            const row = first[i]
            if (row !== undefined) row.ms += read(el).drawMs / count
          }
        }
        for (const el of els) (el as HTMLElement).style.width = ''
        return first
      }, DRAWS)
      const mean = drawn.reduce((sum, d) => sum + d.ms, 0) / drawn.length
      ctx.timing('draw per chart, all five', mean)
      for (const [i, { chart, width, ms }] of drawn.entries()) {
        const row = ROWS[i] ?? ''
        ctx.info(row, `${String(chart.points)} days, ${String(chart.dots.length)} dots, A ${px(chart.bandA)} px, B ${px(chart.bandB)} px`)
        ctx.timing(`${row} draw, mean of ${String(DRAWS)}`, ms)
        assert.equal(chart.points, 14)
        // The two weeks touch, so they share the chart and one line.
        assert.deepEqual([chart.bandA, chart.bandB, chart.edges], [[0, width / 2], [width / 2, width], [width / 2]])
        assert.ok(chart.dots.length === chart.points || chart.dashes.length > 0, 'A day has no dot and no dash')
      }
      assert.ok(mean <= DRAW_BUDGET_MS, `A chart took ${mean.toFixed(3)} ms to draw`)
    })
    await ctx.step('a day reads under the pointer', async () => {
      await charts.first().hover()
      const text = await page.getByTestId('tooltip').innerText()
      assert.match(text, /^[A-Z][a-z]{2} \d{1,2}(, \d{4})?: [\d,]+ runs?$/)
    })
    await ctx.step('a bar per period for models and tools', async () => {
      for (const title of ['MODEL MIX', 'TOOL MIX']) {
        const bars = page.getByRole('region', { name: title }).getByRole('list')
        assert.equal(await bars.count(), 2)
        for (let i = 0; i < 2; i += 1) {
          const segments = await bars.nth(i).getByRole('listitem').evaluateAll((els) => els.map((el) => ({ label: el.textContent, name: el.getAttribute('aria-label') ?? '' })))
          ctx.info(`${title} ${i === 0 ? 'A' : 'B'}`, segments.map((s) => `${s.name} (${s.label})`).join(', '))
          assert.ok(segments.length > 0)
          if (title === 'TOOL MIX') for (const { label } of segments) assert.ok(TOOLS.includes(label.split(' ')[0] ?? ''), `Unexpected tool ${label}`)
        }
      }
      await page.getByRole('region', { name: 'MODEL MIX' }).getByRole('listitem').first().hover()
      assert.match(await page.getByTestId('tooltip').innerText(), / · \d+ \([\d.]+%\)$/)
      await ctx.screenshot('compare-mix')
    })
  },
})
