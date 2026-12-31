/// <reference lib="dom" />
// `walk`: every screen as a person meets it, on made-up runs only. An empty source list, the
// folders added through the real Windows picker, the first scan, the Index, a project, its table
// and trends, a run, "Did it ship?", a period comparison and About; once by mouse, once by keys.
//
//   node scripts/app-check.mjs walk --timeout 300            1,000 runs
//   node scripts/app-check.mjs walk --corpus --timeout 600   10,000 runs
//
// The corpus goes in a new folder under %PUBLIC%, so no picture of the Sources table holds a user
// name, and the walk removes that folder alone. The launch with no saved list is not walked: it
// scans this PC's own folders.
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import appPackage from '../../../apps/runs/package.json' with { type: 'json' }
import { pickAndAdd } from '../../app-check-m1/sources-edit.ts'
import { MANIFEST, teamPlan, writeCorpus } from '../../app-check-m2/corpus.ts'
import type { Manifest } from '../../app-check-m2/corpus.ts'
import { pickRange, prepare, settled } from '../../app-check-m2/index.ts'
import { defineCheck } from '../check-api.ts'
import type { CheckContext } from '../check-api.ts'
import { openProject } from './project-shell.ts'

const SMALL = 1_000
const LARGE = 10_000
const ROWS = '[aria-label="Runs"] [data-slot="table-viewport"] tr[data-row-id]'
/** Moves across one element while frames are counted. */
const MOVES = 120
/** A frame this long was missed at 60 a second. */
const LATE_MS = 25

/** This walk's own folder: `prepare` makes it, and only it is ever removed. */
let corpusDir = ''

function removeCorpus(): void {
  if (corpusDir === '') return
  rmSync(corpusDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  corpusDir = ''
}

const hash = (ctx: CheckContext): Promise<string> => ctx.page.evaluate(() => decodeURIComponent(location.hash))
const manifestOf = (): Manifest => JSON.parse(readFileSync(join(corpusDir, MANIFEST), 'utf8')) as Manifest

async function shot(ctx: CheckContext, name: string): Promise<void> {
  const spill = await ctx.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  assert.ok(spill <= 0, `${name}: the page is ${String(spill)} px wider than the window`)
  await ctx.screenshot(name)
}

/** Waits for "Did it ship?" to answer, "Unknown" included. An error in its place fails with what it says. */
async function delivered(ctx: CheckContext): Promise<void> {
  const screen = ctx.page.getByTestId('screen-delivery')
  const why = screen.getByTestId('delivery-why')
  const alert = screen.getByRole('alert')
  await why.or(alert).first().waitFor()
  if (await why.count() === 0) assert.fail(`"Did it ship?" did not answer: ${await alert.first().innerText()}`)
  // The answer's sign and word can come back on two lines.
  ctx.info('Did it ship?', (await screen.getByTestId('delivery-answer').innerText()).trim().replace(/\s+/g, ' '))
}

/** Frames a second with the pointer still: what this screen can show at all. */
async function idleRate(ctx: CheckContext): Promise<void> {
  const perSecond = await ctx.page.evaluate(() => new Promise<number>((done) => {
    let first: number | null = null
    let count = 0
    const tick = (at: number): void => {
      if (first === null) first = at
      else count += 1
      if (at - first < 2000) requestAnimationFrame(tick)
      else done((1000 * count) / (at - first))
    }
    requestAnimationFrame(tick)
  }))
  ctx.info('pointer still', `${perSecond.toFixed(1)} frames a second`)
}

/** Sweeps the pointer across the element and reports how the frames came while it moved. */
async function frames(ctx: CheckContext, name: string, testId: string): Promise<void> {
  const box = await ctx.page.getByTestId(testId).first().boundingBox()
  assert.ok(box !== null, `${name}: no ${testId}`)
  await ctx.page.evaluate(() => {
    const w = window as unknown as { walkFrames?: number[] }
    const times: number[] = []
    w.walkFrames = times
    const tick = (at: number): void => {
      if (w.walkFrames !== times) return
      times.push(at)
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  for (let i = 0; i < MOVES; i += 1) {
    const t = i / (MOVES - 1)
    await ctx.page.mouse.move(box.x + box.width * (0.05 + 0.9 * t), box.y + box.height * (0.5 + 0.3 * Math.sin(t * 12)), { steps: 3 })
  }
  const times = await ctx.page.evaluate(() => {
    const w = window as unknown as { walkFrames?: number[] }
    const seen = w.walkFrames ?? []
    delete w.walkFrames
    return seen
  })
  const gaps = times.slice(1).map((at, i) => at - (times[i] ?? at)).sort((a, b) => a - b)
  assert.ok(gaps.length > 30, `${name}: only ${String(gaps.length)} frames while the pointer moved`)
  const at = (q: number): number => gaps[Math.min(gaps.length - 1, Math.floor(q * gaps.length))] ?? 0
  const perSecond = (1000 * gaps.length) / gaps.reduce((sum, gap) => sum + gap, 0)
  const late = gaps.filter((gap) => gap > LATE_MS).length
  ctx.info(`${name} pointer`, `${perSecond.toFixed(1)} frames a second, gap p50 ${at(0.5).toFixed(1)} ms, p95 ${at(0.95).toFixed(1)} ms, ${String(late)} of ${String(gaps.length)} over ${String(LATE_MS)} ms`)
  assert.ok(late / gaps.length <= 0.05, `${name}: ${String(late)} of ${String(gaps.length)} frames came late`)
}

/** Notes the cells of a column, or the element, whose text runs past its box. */
async function noteClipped(ctx: CheckContext, found: string[], scope: string, column: string | null): Promise<void> {
  const seen = await ctx.page.evaluate(([at, header]) => {
    const root = document.querySelector(at ?? '')
    if (root === null) return null
    const head = header === null ? undefined : [...root.querySelectorAll('th')].find((th) => th.textContent.trim().startsWith(header ?? ''))
    const cells = header === null ? [root] : head === undefined ? [] : [...root.querySelectorAll(`tbody tr > td:nth-child(${String(head.cellIndex + 1)})`)]
    const cut = cells.filter((cell) => [cell, ...cell.querySelectorAll('*')].some((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth))
    return { cells: cells.length, cut: cut.length, first: cut[0]?.textContent ?? '' }
  }, [scope, column] as const)
  const name = column ?? scope
  assert.ok(seen !== null && seen.cells > 0, `Nothing to measure for ${name}`)
  if (seen.cut > 0) found.push(`${name}: ${String(seen.cut)} of ${String(seen.cells)} cut off`)
}

async function timed(ctx: CheckContext, what: string, open: () => Promise<void>): Promise<void> {
  const from = performance.now()
  await open()
  ctx.info('open', `${what}: ${(performance.now() - from).toFixed(0)} ms`)
}

async function atIndex(ctx: CheckContext): Promise<void> {
  await ctx.page.getByTestId('screen-index').waitFor()
}

/**
 * Waits for Compare to finish drawing. Switching scope shows the old figures for one render, then
 * none, then the new ones, so the counts and `heading` are read together until they all hold.
 */
export async function compareDrawn(ctx: CheckContext, heading = ''): Promise<void> {
  const { page } = ctx
  const want = { cells: 5, galaxies: 2, sparklines: 5, headed: true }
  const read = (): Promise<typeof want> => page.evaluate((start) => {
    const count = (selector: string): number => document.querySelectorAll(`[data-testid="screen-compare"] ${selector}`).length
    return {
      cells: count('td[data-polarity]'),
      galaxies: count('[data-testid="galaxy-field"][data-mode="compareSnapshot"]'),
      sparklines: count('[data-testid="sparkline"]'),
      headed: document.querySelector('[data-testid="screen-compare"] h1')?.textContent.startsWith(start) ?? false,
    }
  }, heading)
  const until = Date.now() + 30_000
  let seen = await read()
  while (!isDeepStrictEqual(seen, want) && Date.now() < until) {
    await page.waitForTimeout(50)
    seen = await read()
  }
  assert.ok(isDeepStrictEqual(seen, want), `Compare drew ${JSON.stringify(seen)}, expected ${JSON.stringify(want)}`)
  for (const title of ['MODEL MIX', 'TOOL MIX']) await page.getByRole('region', { name: title }).waitFor()
}

async function recordDrawn(ctx: CheckContext): Promise<void> {
  await ctx.page.getByTestId('screen-record').getByRole('grid').first().waitFor()
}

async function openAbout(ctx: CheckContext, by: 'mouse' | 'keys'): Promise<void> {
  const { page } = ctx
  const sources = page.getByTestId('topbar-sources').getByRole('button')
  const version = page.getByTestId('screen-sources').locator('footer').getByRole('button', { name: `v${appPackage.version}`, exact: true })
  for (const button of [sources, version]) {
    if (by === 'mouse') await button.click()
    else await button.press('Enter')
  }
  await page.getByRole('dialog', { name: /^About / }).waitFor()
}

export default defineCheck({
  description: 'Walk every screen on made-up runs, by mouse and by keys. --corpus walks 10,000 runs, not 1,000.',
  flags: ['--corpus'],
  prepare(profile, args) {
    prepare(profile, ['--empty'])
    corpusDir = mkdtempSync(join(process.env['PUBLIC'] ?? 'C:\\Users\\Public', 'telltale-walk-'))
    // After a failed launch or step `run` does not reach its end. The exit comes after the app is closed.
    process.once('exit', removeCorpus)
    writeCorpus(corpusDir, teamPlan(args.includes('--corpus') ? LARGE : SMALL))
  },
  async run(ctx) {
    const { page } = ctx
    const errors: string[] = []
    page.on('pageerror', (err) => errors.push(err.message.split('\n')[0] ?? ''))
    const manifest = manifestOf()
    const clipped: string[] = []

    await ctx.step('an empty source list says how to begin', async () => {
      await page.getByText('No sources configured — open Sources to add log folders', { exact: true }).waitFor()
      await shot(ctx, '1-index-empty')
      await page.getByTestId('topbar-sources').getByRole('button').click()
      await page.getByText('No log folders configured yet.', { exact: true }).waitFor()
      await shot(ctx, '2-sources-empty')
    })

    await ctx.step('the folders go in through the Windows picker and the first scan finds every run', async () => {
      const started = Date.now()
      // The picker labels each folder with this PC's name; give each its made-up one, as a person can.
      for (const root of manifest.roots) {
        const added = await pickAndAdd(ctx, join(corpusDir, root.path))
        const row = page.locator(`tr[data-row-id="${added.id}"]`)
        await row.hover()
        await row.getByRole('button', { name: /^Edit label for / }).click()
        await row.getByRole('textbox').fill(root.source)
        await row.getByRole('textbox').press('Enter')
        await row.getByRole('textbox').waitFor({ state: 'detached' })
      }
      await shot(ctx, '3-sources')
      await noteClipped(ctx, clipped, '[data-testid="screen-sources"]', 'range')
      await page.getByTestId('topbar-breadcrumb').getByRole('button', { name: 'All projects' }).click()
      await atIndex(ctx)
      await pickRange(ctx, 'All')
      const screen = await settled(ctx, ctx.timeoutSeconds)
      ctx.timing(`first scan of ${String(manifest.runs)} runs, from the first folder`, Date.now() - started)
      assert.equal(screen.state?.dots, manifest.runs, 'The Index does not draw every run')
      await shot(ctx, '4-index')
      await noteClipped(ctx, clipped, '[data-testid="strip-caption"]', null)
      await idleRate(ctx)
      await frames(ctx, 'Index dots', 'galaxy-canvas')
    })

    await ctx.step('mouse: a double click opens the largest project', async () => {
      await openProject(ctx, 'double-click')
      await shot(ctx, '5-project-table')
      await frames(ctx, 'Project dots', 'galaxy-canvas')
    })

    await ctx.step('mouse: the table sorts and the trends draw by day and by week', async () => {
      const header = page.getByLabel('Runs', { exact: true }).getByRole('columnheader', { name: 'EST.$' })
      await header.getByRole('button').click()
      assert.match(await header.getAttribute('aria-sort') ?? '', /ending$/)
      await page.getByRole('tab', { name: 'Trends' }).click()
      await pickRange(ctx, '30d')
      const charts = page.getByTestId('dot-chart')
      await charts.nth(2).waitFor()
      assert.equal(await charts.count(), 3)
      await shot(ctx, '6-project-trends')
      await frames(ctx, 'Trend charts', 'dot-chart')
      await page.getByRole('tab', { name: 'per week' }).click()
      await page.getByRole('heading', { name: 'RUNS PER WEEK' }).waitFor()
      await page.getByRole('tab', { name: 'Totals & runs' }).click()
      await pickRange(ctx, 'All')
      await page.locator(ROWS).first().waitFor()
    })

    await ctx.step('mouse: a row opens its run, "Did it ship?" answers, and the breadcrumb returns', async () => {
      const project = await hash(ctx)
      const crumb = page.getByTestId('topbar-breadcrumb').getByRole('button').nth(1)
      await page.locator(ROWS).first().click()
      await recordDrawn(ctx)
      const record = await hash(ctx)
      await shot(ctx, '7-record')
      await noteClipped(ctx, clipped, '[data-testid="screen-record"]', 'tokens')
      await page.getByRole('button', { name: 'Did it ship?' }).click()
      await delivered(ctx)
      await shot(ctx, '8-delivery')
      await crumb.click()
      await recordDrawn(ctx)
      assert.equal(await hash(ctx), record)
      await crumb.click()
      await page.locator(ROWS).first().waitFor()
      assert.equal(await hash(ctx), project, 'The project breadcrumb did not open the project')
    })

    await ctx.step('mouse: Compare periods opens this project’s two periods', async () => {
      const project = await hash(ctx)
      await timed(ctx, 'Compare periods, one project', async () => {
        await page.getByRole('button', { name: 'Compare periods' }).click()
        await compareDrawn(ctx)
      })
      await shot(ctx, '9-compare')
      await frames(ctx, 'Compare dots', 'galaxy-canvas')
      await frames(ctx, 'Compare charts', 'sparkline')
      await timed(ctx, 'back from Compare to the project', async () => {
        await page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('button').nth(1).click()
        await page.locator(ROWS).first().waitFor()
      })
      assert.equal(await hash(ctx), project)
      await page.getByRole('button', { name: 'Compare periods' }).click()
      await timed(ctx, 'Compare all projects', async () => {
        await page.getByRole('button', { name: 'Compare all projects' }).click()
        await page.getByRole('button', { name: 'Compare all projects' }).waitFor({ state: 'detached' })
        await compareDrawn(ctx, 'All projects')
      })
      assert.ok(!(await hash(ctx)).startsWith('#/compare/'), 'Compare still names one project')
      await shot(ctx, '10-compare-all')
      await page.getByTestId('topbar-breadcrumb').getByRole('button', { name: 'All projects' }).click()
      await atIndex(ctx)
    })

    await ctx.step('mouse: About opens from Sources and closes', async () => {
      await openAbout(ctx, 'mouse')
      // The Sources table shows behind the dialog. It holds only the made-up folders.
      await ctx.screenshot('11-about')
      await page.getByRole('dialog').getByRole('button', { name: /close/i }).click()
      await page.getByRole('dialog').waitFor({ state: 'detached' })
      await page.getByTestId('topbar-breadcrumb').getByRole('button', { name: 'All projects' }).click()
      await atIndex(ctx)
    })

    await ctx.step('keys: F opens a project, Enter a run, and Escape steps back out', async () => {
      await openProject(ctx, 'F')
      const project = await hash(ctx)
      await page.getByLabel('Runs', { exact: true }).getByRole('grid').focus()
      await page.keyboard.press('Home')
      await page.keyboard.press('ArrowDown')
      await page.keyboard.press('Enter')
      await recordDrawn(ctx)
      await page.getByRole('button', { name: 'Did it ship?' }).press('Enter')
      await delivered(ctx)
      await page.keyboard.press('Escape')
      await recordDrawn(ctx)
      await page.keyboard.press('Escape')
      await page.locator(ROWS).first().waitFor()
      assert.equal(await hash(ctx), project)
      await page.getByRole('button', { name: 'Compare periods' }).press('Enter')
      await compareDrawn(ctx)
      // Escape in the open period picker closes the picker alone.
      const comparison = await hash(ctx)
      await page.getByRole('button', { name: /^Period B/ }).press('Enter')
      await page.getByRole('dialog').waitFor()
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({ state: 'detached' })
      assert.equal(await hash(ctx), comparison, 'Escape in the picker left Compare')
      await page.keyboard.press('Escape')
      await page.locator(ROWS).first().waitFor()
      assert.equal(await hash(ctx), project)
      await page.keyboard.press('Escape')
      await atIndex(ctx)
    })

    await ctx.step('keys: About opens and Escape closes it', async () => {
      await openAbout(ctx, 'keys')
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({ state: 'detached' })
    })

    await ctx.step('no date or token figure is cut off', () => {
      assert.deepEqual(clipped, [], `Cut off: ${clipped.join('; ')}`)
      return Promise.resolve()
    })

    await ctx.step('no screen threw an error', () => {
      assert.deepEqual(errors, [])
      return Promise.resolve()
    })
    removeCorpus()
  },
})
