/// <reference lib="dom" />
// `compare-galaxies`: the two period galaxies of the largest project and the model key between
// them. Run it on your logs, or with `--spec-dataset` for the fixed fictional runs. Either needs
// runs in both of the two weeks it opens: the last two, or Nov 8 to 21 of the dataset.
import { strict as assert } from 'node:assert'
import { prepare } from '../../app-check-m2/index.ts'
import { defineCheck } from '../check-api.ts'
import type { CheckContext } from '../check-api.ts'
import { openProject } from './project-shell.ts'

/** What the check reads of `GalaxyFieldState` (`galaxy-scene.ts`, which this package cannot load). */
interface Field {
  dots: number
  expected: number
  camera: { x: number; y: number; s: number }
}

/** Opens the largest project's two weeks, Period A first, and waits for the table. */
export async function openWeeks(ctx: CheckContext): Promise<void> {
  await openProject(ctx, 'double-click')
  await showWeeks(ctx)
}

/** Shows those two weeks for the project, or the scope, already open. */
export async function showWeeks(ctx: CheckContext): Promise<void> {
  await ctx.page.evaluate((fixed) => {
    const today = fixed ? new Date(2026, 10, 21) : new Date()
    const at = (offset: number) => String(new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset).getTime())
    location.hash = `${location.hash.replace('#/project/', '#/compare/').replace(/\?.*/, '')}?a=${at(-13)},${at(-6)}&b=${at(-6)},${at(1)}`
  }, ctx.args.includes('--spec-dataset'))
  await ctx.page.locator('td[data-polarity]').first().waitFor()
}

/** Both cards, once each has drawn the runs its heading counts. */
async function cards(ctx: CheckContext): Promise<{ title: string; field: Field }[]> {
  await ctx.page.waitForFunction(() => {
    const fields = [...document.querySelectorAll<HTMLElement>('[data-testid="galaxy-field"][data-mode="compareSnapshot"]')]
    return fields.length === 2 && fields.every((el) => {
      const { dots } = JSON.parse(el.dataset['state'] ?? '{}') as { dots?: number }
      const count = / · ([\d,]+) runs?$/.exec(el.closest('section')?.querySelector('h2')?.textContent ?? '')?.[1]
      return count !== undefined && dots === Number(count.replaceAll(',', ''))
    })
  })
  return ctx.page.locator('[data-testid="galaxy-field"][data-mode="compareSnapshot"]').evaluateAll((fields) => fields.map((el) => ({
    title: el.closest('section')?.querySelector('h2')?.textContent ?? '',
    field: JSON.parse((el as HTMLElement).dataset['state'] ?? '{}') as Field,
  })))
}

const models = (ctx: CheckContext) => ctx.page.getByRole('list', { name: 'Models' }).getByRole('listitem').allTextContents()

export default defineCheck({
  description: 'Draw both periods’ galaxies on one scale with one model key, and hold them still',
  flags: ['--spec-dataset'],
  prepare,
  async run(ctx) {
    const { page } = ctx
    await ctx.step('two galaxies on one scale', async () => {
      await openWeeks(ctx)
      const drawn = await cards(ctx)
      for (const { title, field } of drawn) {
        ctx.info('card', `${title}: ${String(field.dots)} of ${String(field.expected)} dots`)
        assert.equal(field.dots, field.expected)
        assert.ok(field.dots > 0, 'A period has no runs')
      }
      assert.deepEqual(drawn[0]?.field.camera, drawn[1]?.field.camera, 'The cards are on two scales')
      const key = await models(ctx)
      ctx.info('model key', key.join(', '))
      assert.ok(key.length > 0 && new Set(key).size === key.length)
      await ctx.screenshot('compare-galaxies')
    })
    await ctx.step('the wheel and a drag leave them still', async () => {
      const before = await cards(ctx)
      const box = await page.getByTestId('galaxy-canvas').first().boundingBox()
      assert.ok(box !== null)
      const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 60, y + 20)
      await page.mouse.up()
      await page.mouse.wheel(0, -300)
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
      assert.deepEqual((await cards(ctx)).map((c) => c.field.camera), before.map((c) => c.field.camera))
    })
    await ctx.step('other periods, one of them empty', async () => {
      const before = (await cards(ctx)).map((c) => c.title)
      await page.evaluate(() => {
        // Long before any log, and inside the ten years a comparison may span.
        const at = (day: number) => String(new Date(new Date().getFullYear() - 5, 0, day).getTime())
        location.hash = location.hash.replace(/a=[^&]+/, `a=${at(1)},${at(8)}`)
      })
      await page.getByText('No runs in this period').first().waitFor()
      const after = await cards(ctx)
      assert.match(after[0]?.title ?? '', / · 0 runs$/)
      assert.notDeepEqual(after.map((c) => c.title), before)
      ctx.info('empty card', after[0]?.title ?? '')
    })
  },
})
