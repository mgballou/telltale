/// <reference lib="dom" />
import { strict as assert } from 'node:assert'
import { defineCheck } from '../check-api.ts'
import type { CheckContext } from '../check-api.ts'
import { canvasBox, pickRange, prepare, settled } from '../../app-check-m2/index.ts'

interface Hull {
  id: string
  runs: number
  x: number
  y: number
}

export async function openProject(ctx: CheckContext, via: 'F' | 'double-click'): Promise<void> {
  const { page } = ctx
  await pickRange(ctx, 'All')
  await settled(ctx, ctx.timeoutSeconds)
  const largest = await page.evaluate(() => {
    const mark = performance.getEntriesByName('runs:index-frame').at(-1) as PerformanceMark
    const hulls = mark.detail.hulls as Hull[]
    const field = document.querySelector<HTMLElement>('[data-testid="galaxy-field"]')
    const { camera } = JSON.parse(field?.dataset['state'] ?? '{}') as { camera: { x: number; y: number; s: number } }
    const hull = hulls.sort((a, b) => b.runs - a.runs)[0]
    if (!hull || !hull.runs) throw new Error('The Index has no runs')
    return { id: hull.id, dx: (hull.x - camera.x) * camera.s, dy: (hull.y - camera.y) * camera.s }
  })
  const box = await canvasBox(ctx)
  const start = performance.now()
  if (via === 'F') await page.keyboard.press('f')
  else await page.mouse.dblclick(box.left + box.width / 2 + largest.dx, box.top + box.height / 2 + largest.dy)
  await page.waitForFunction(() => {
    const field = document.querySelector<HTMLElement>('[data-mode="project"][data-testid="galaxy-field"]')
    return field && JSON.parse(field.dataset['state'] ?? '{}').galaxies === 1 && document.querySelector('[data-status="ok"]')
  })
  ctx.timing(via, performance.now() - start)
  const id = await page.evaluate(() => decodeURIComponent(location.hash.slice('#/project/'.length)))
  assert.ok(page.url().includes('#/project/') && id.length > 0, 'Project hash is missing')
  if (via === 'double-click') assert.ok(id === largest.id, 'Double-click opened the wrong project')
  const canvas = await canvasBox(ctx)
  const drawer = await page.getByLabel('Project details').boundingBox()
  const width = await page.evaluate(() => innerWidth)
  assert.ok(drawer && Math.abs(drawer.width - Math.max(480, width / 2)) <= 1)
  assert.ok(Math.abs(canvas.width + drawer.width - width) <= 1 && canvas.left === 0)
  const frame = await page.evaluate(() => (performance.getEntriesByName('runs:project-frame').at(-1) as PerformanceMark).detail as { dots: number; expected: number })
  assert.equal(frame.dots, frame.expected)
  ctx.info(via, `canvas ${canvas.width}×${canvas.height}, drawer ${drawer.width}, ${frame.dots} dots`)
}

export default defineCheck({
  description: 'Open projects from the Index and check the galaxy and drawer split',
  flags: ['--spec-dataset'],
  prepare,
  async run(ctx) {
    const { page } = ctx
    const camera = () => page.evaluate(() => {
      const field = document.querySelector<HTMLElement>('[data-testid="galaxy-field"][data-mode="project"]')
      const state = JSON.parse(field?.dataset['state'] ?? '{}') as { camera?: { x: number; y: number; s: number } }
      if (state.camera === undefined) throw new Error('Project camera is unavailable')
      return state.camera
    })
    await ctx.step('F opens Project and Escape returns', async () => {
      await openProject(ctx, 'F')
      assert.ok(await page.getByRole('button', { name: 'Compare periods' }).isEnabled())
      const initial = await camera()
      const canvas = await canvasBox(ctx)
      await page.mouse.move(canvas.left + canvas.width / 2, canvas.top + canvas.height / 2)
      await page.mouse.wheel(0, -100)
      await page.waitForFunction((scale) => {
        const field = document.querySelector<HTMLElement>('[data-testid="galaxy-field"][data-mode="project"]')
        const state = JSON.parse(field?.dataset['state'] ?? '{}') as { camera?: { s: number } }
        return (state.camera?.s ?? 0) > scale
      }, initial.s)
      const zoomed = await camera()
      await page.getByRole('tab', { name: 'Trends' }).click()
      assert.deepEqual(await camera(), zoomed)
      await page.getByRole('tab', { name: 'Totals & runs' }).click()
      assert.deepEqual(await camera(), zoomed)
      await pickRange(ctx, '7d')
      await page.getByTestId('project-range').filter({ hasText: '(7d)' }).waitFor()
      await page.keyboard.press('Escape')
      await page.getByTestId('screen-index').waitFor()
    })
    await ctx.step('double-click opens the largest project', async () => {
      await openProject(ctx, 'double-click')
      await page.getByTestId('topbar-esc').click()
      await page.getByTestId('screen-index').waitFor()
    })
  },
})
