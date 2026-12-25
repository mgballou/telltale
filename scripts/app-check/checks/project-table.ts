/// <reference lib="dom" />
// `project-table`: the largest project's runs table: every column both ways, the hover ring, the
// dot's tooltip, and opening a run and coming back.
//
//   node scripts/app-check.mjs project-table --timeout 120                  your logs
//   node scripts/app-check.mjs project-table --spec-dataset --timeout 120   the 1,070-run spec dataset
//
// It reads the rows as the page writes them, and prints counts and times only: no title, model,
// label or id.
import { strict as assert } from 'node:assert'
import { canvasBox, prepare } from '../../app-check-m2/index.ts'
import { defineCheck } from '../check-api.ts'
import type { CheckContext } from '../check-api.ts'
import { openProject } from './project-shell.ts'

const COLUMNS = ['STARTED', 'TITLE', 'MODEL', 'SOURCE', 'WALL', 'TOKENS', 'EST.$'] as const
const VIEWPORT = '[aria-label="Runs"] [data-slot="table-viewport"]'
const ROWS = `${VIEWPORT} tr[data-row-id]`

interface Gathered {
  readonly ids: string[]
  readonly cells: string[][]
  readonly most: number
  readonly overlaps: number
}

/** Scrolls the table from top to bottom and reads every row once. */
async function gather(ctx: CheckContext): Promise<Gathered> {
  return ctx.page.evaluate(async ([viewportAt, rowsAt]) => {
    const viewport = document.querySelector<HTMLElement>(viewportAt)
    if (viewport === null) throw new Error('No runs table')
    const seen = new Map<number, { id: string; cells: string[] }>()
    let most = 0
    let overlaps = 0
    const frame = () => new Promise((done) => requestAnimationFrame(done))
    for (let top = 0; ; top += viewport.clientHeight) {
      viewport.scrollTop = top
      await frame()
      await frame()
      const rows = [...document.querySelectorAll<HTMLTableRowElement>(rowsAt)]
      most = Math.max(most, rows.length)
      rows.forEach((row, i) => {
        const box = row.getBoundingClientRect()
        const next = rows[i + 1]?.getBoundingClientRect()
        const spills = [...row.querySelectorAll('td > *')].some((el) => {
          const inner = el.getBoundingClientRect()
          return inner.top < box.top - 0.5 || inner.bottom > box.bottom + 0.5
        })
        if (spills || (next !== undefined && next.top < box.bottom - 0.5)) overlaps += 1
        seen.set(Number(row.getAttribute('aria-rowindex')), { id: row.dataset['rowId'] ?? '', cells: [...row.cells].map((c) => c.textContent ?? '') })
      })
      if (top + viewport.clientHeight >= viewport.scrollHeight) break
    }
    viewport.scrollTop = 0
    const inOrder = [...seen].sort(([a], [b]) => a - b).map(([, row]) => row)
    return { ids: inOrder.map((r) => r.id), cells: inOrder.map((r) => r.cells), most, overlaps }
  }, [VIEWPORT, ROWS] as const)
}

const UNITS: Readonly<Record<string, number>> = { K: 1e3, M: 1e6, B: 1e9, s: 1, m: 60, h: 3600, d: 86_400 }
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

/** A cell's figure as a number, its text, or null for a dash. */
function keyOf(column: (typeof COLUMNS)[number], text: string): string | number | null {
  if (text === '—') return null
  switch (column) {
    case 'STARTED':
      return Date.parse(/, \d{4} /.test(text) ? text : text.replace(/ (\d\d:)/, `, ${String(new Date().getFullYear())} $1`))
    case 'WALL':
      return text.split(' ').reduce((n, part) => n + Number.parseFloat(part) * (UNITS[part.slice(-1)] ?? NaN), 0)
    case 'TOKENS':
      return Number.parseFloat(text) * (UNITS[text.slice(-1)] ?? 1)
    case 'EST.$':
      return text.startsWith('<') ? 0 : Number.parseFloat(text.replace(/[$,]/g, ''))
    default:
      return text
  }
}

/** Counts the dashes, which must all be last, and fails on the first pair out of order. */
function checkOrder(column: (typeof COLUMNS)[number], direction: string, cells: readonly string[][]): number {
  const keys = cells.map((row) => keyOf(column, row[COLUMNS.indexOf(column)] ?? ''))
  const measured = keys.findIndex((k) => k === null)
  const shown = measured === -1 ? keys : keys.slice(0, measured)
  assert.ok(keys.slice(shown.length).every((k) => k === null), `${column} ${direction}: a run with no figure is not last`)
  shown.forEach((b, i) => {
    const a = shown[i - 1]
    if (a == null || b === null) return
    const step = typeof a === 'number' && typeof b === 'number' ? a - b : collator.compare(String(a), String(b))
    assert.ok(!Number.isNaN(step), `${column}: row ${String(i + 1)} has no readable figure`)
    assert.ok(direction === 'ascending' ? step <= 0 : step >= 0, `${column} ${direction}: rows ${String(i)} and ${String(i + 1)} are out of order`)
  })
  return keys.length - shown.length
}

const rings = (ctx: CheckContext, count: number) => ctx.page.waitForFunction((n) => {
  const state = JSON.parse(document.querySelector<HTMLElement>('[data-testid="galaxy-field"]')?.dataset['state'] ?? '{}') as Record<string, number>
  return (state['hoverRings'] ?? 0) + (state['matchedRings'] ?? 0) + (state['searchRings'] ?? 0) === n
}, count)

const header = (ctx: CheckContext, column: string) => ctx.page.getByLabel('Runs', { exact: true }).getByRole('columnheader', { name: column })
const hashRun = (ctx: CheckContext) => ctx.page.evaluate(() => decodeURIComponent(location.hash.replace('#/run/', '')))

export default defineCheck({
  description: 'Sort the largest project’s runs by every column, ring a hovered row’s dot, and open runs from the table',
  flags: ['--spec-dataset'],
  prepare,
  async run(ctx) {
    const { page } = ctx
    await ctx.step('every run of the largest project, newest first', async () => {
      await openProject(ctx, 'double-click')
      const count = await page.evaluate(() => ((performance.getEntriesByName('runs:project-page').at(-1) as PerformanceMark).detail as { totals: { runCount: number } }).totals.runCount)
      const all = await gather(ctx)
      assert.equal(await header(ctx, 'STARTED').getAttribute('aria-sort'), 'descending')
      checkOrder('STARTED', 'descending', all.cells)
      assert.equal(all.ids.length, count)
      assert.equal(new Set(all.ids).size, count)
      assert.equal(all.overlaps, 0, 'A row runs into the next one')
      assert.ok(all.most < 60, `${String(all.most)} rows are in the page at once`)
      ctx.info('rows', `${String(count)} runs, at most ${String(all.most)} in the page`)
      await ctx.screenshot('project-table-newest')
    })
    await ctx.step('each column sorts both ways', async () => {
      for (const column of COLUMNS) {
        const directions = new Set<string>()
        let last = 0
        for (let click = 0; click < 2; click += 1) {
          await header(ctx, column).getByRole('button').click()
          const direction = await header(ctx, column).getAttribute('aria-sort') ?? 'none'
          directions.add(direction)
          last = checkOrder(column, direction, (await gather(ctx)).cells)
        }
        assert.deepEqual([...directions].sort(), ['ascending', 'descending'], `${column} did not reverse`)
        ctx.info(column, `ascending and descending, ${String(last)} runs with no figure last both ways`)
      }
    })
    await ctx.step('a hovered row rings one dot, and leaving clears it', async () => {
      await rings(ctx, 0)
      await page.locator(ROWS).first().hover()
      await rings(ctx, 1)
      await ctx.screenshot('project-table-hover')
      await header(ctx, 'TITLE').hover()
      await rings(ctx, 0)
    })
    await ctx.step('a hovered dot opens its tooltip in the same frame', async () => {
      const box = await canvasBox(ctx)
      await page.evaluate(() => {
        const w = window as unknown as { tipInFrame?: boolean }
        window.addEventListener('pointermove', () => {
          requestAnimationFrame(() => {
            if (document.querySelector('[role="tooltip"]') !== null) w.tipInFrame ??= true
          })
        }, { capture: true })
        // A tooltip first seen by a later frame came too late.
        new MutationObserver(() => {
          if (document.querySelector('[role="tooltip"]') !== null) requestAnimationFrame(() => { w.tipInFrame ??= false })
        }).observe(document.body, { childList: true, subtree: true })
      })
      // The newest runs sit at the core, so a dot is near the middle.
      const tip = page.getByRole('tooltip', { includeHidden: true })
      for (let i = 0; i < 80 && (await tip.count()) === 0; i += 1) {
        const r = 1.5 * i
        await page.mouse.move(box.left + box.width / 2 + r * Math.cos(i), box.top + box.height / 2 + r * Math.sin(i))
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
      }
      assert.match(await tip.innerText(), /^Est\. [\s\S]*tok/)
      assert.equal(await page.evaluate(() => (window as unknown as { tipInFrame?: boolean }).tipInFrame), true, 'The tooltip took more than a frame')
      await rings(ctx, 1)
      await ctx.screenshot('project-table-dot')
    })
    await ctx.step('a click opens the run, and Back keeps the sort and scroll', async () => {
      await header(ctx, 'EST.$').getByRole('button').click()
      const sort = await header(ctx, 'EST.$').getAttribute('aria-sort')
      const top = await page.locator(VIEWPORT).evaluate((el) => {
        el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) / 2)
        return el.scrollTop
      })
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
      const id = await page.locator(VIEWPORT).evaluate((el) => {
        const box = el.getBoundingClientRect()
        return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest<HTMLElement>('tr')?.dataset['rowId'] ?? ''
      })
      await page.locator(`${VIEWPORT} tr[data-row-id="${id}"]`).click()
      await page.getByTestId('route-record').waitFor()
      assert.ok(await hashRun(ctx) === id, 'The click opened another run')
      await page.getByTestId('route-record').getByRole('grid').first().waitFor()
      await page.goBack()
      await page.locator(ROWS).first().waitFor()
      assert.equal(await header(ctx, 'EST.$').getAttribute('aria-sort'), sort)
      assert.equal(await page.locator(VIEWPORT).evaluate((el) => el.scrollTop), top)
      await ctx.screenshot('project-table-back')
    })
    await ctx.step('the arrow keys and Enter open a run', async () => {
      const grid = page.getByLabel('Runs', { exact: true }).getByRole('grid')
      await grid.focus()
      await page.keyboard.press('Home')
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('ArrowUp')
      const id = await page.locator(`${ROWS}[aria-rowindex="3"][aria-selected="true"]`).getAttribute('data-row-id')
      await page.keyboard.press('Enter')
      await page.getByTestId('route-record').waitFor()
      assert.ok(await hashRun(ctx) === id, 'Enter opened another run')
    })
  },
})
