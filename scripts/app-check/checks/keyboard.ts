/// <reference lib="dom" />
// `keyboard`: the app with the mouse put away, on made-up runs. Tab reaches the galaxy, arrows find
// a project and a run, Enter opens them, and Escape comes back to the same places. Then Tab goes
// through every screen: each stop must be in view with a ring around it, and none may hold the
// keys. Then the same screens in a contrast theme, and a snap with reduced motion.
//
//   node scripts/app-check.mjs keyboard --spec-dataset --timeout 300
import { strict as assert } from 'node:assert'

import { prepare, settled, until } from '../../app-check-m2/index.ts'
import { defineCheck } from '../check-api.ts'
import type { CheckContext } from '../check-api.ts'
import { compareDrawn } from './walk.ts'

/** More Tab stops than any screen has. */
const MOST_STOPS = 90
/** Longer than the galaxy waits before it says what the keys are on. */
const SAID_MS = 600

interface Field {
  readonly mode: string
  readonly cursor: string | null
  readonly hovered: string | null
  readonly focused: boolean
  readonly said: string
  readonly tooltips: number
}

const field = (ctx: CheckContext): Promise<Field> =>
  ctx.page.evaluate(() => {
    const box = document.querySelector<HTMLElement>('[data-testid="galaxy-field"]')
    const { cursor = null, hovered = null } = JSON.parse(box?.dataset['state'] ?? '{}') as { cursor?: string | null; hovered?: string | null }
    return {
      mode: box?.dataset['mode'] ?? '',
      cursor,
      hovered,
      focused: document.activeElement?.getAttribute('data-testid') === 'galaxy-canvas',
      said: document.querySelector('[data-testid="galaxy-said"]')?.textContent ?? '',
      tooltips: document.querySelectorAll('[role="tooltip"]').length,
    }
  })

const hash = (ctx: CheckContext): Promise<string> => ctx.page.evaluate(() => decodeURIComponent(location.hash))

async function press(ctx: CheckContext, key: string): Promise<void> {
  await ctx.page.keyboard.press(key)
  await ctx.page.waitForTimeout(60)
}

/** Waits until the galaxy of `mode` has focus with its keys on something. */
const onField = (ctx: CheckContext, mode: string): Promise<Field> =>
  until(ctx, `${mode} galaxy with the keys`, 20, async () => {
    const now = await field(ctx)
    return now.mode === mode && now.focused && now.cursor !== null ? now : undefined
  })

interface Stop {
  readonly name: string
  readonly isBody: boolean
  readonly ring: boolean
  readonly inView: boolean
}

/** The element with focus: what it is, whether a ring or an outline marks it, and whether it is in the window. */
const stopNow = (ctx: CheckContext): Promise<Stop> =>
  ctx.page.evaluate(() => {
    const el = document.activeElement
    if (el === null || el === document.body) return { name: 'the page', isBody: true, ring: false, inView: false }
    const style = getComputedStyle(el)
    const box = el.getBoundingClientRect()
    const label = el.getAttribute('aria-label') ?? el.textContent.trim().replace(/\s+/g, ' ')
    return {
      name: `${el.getAttribute('role') ?? el.tagName.toLowerCase()} "${label.slice(0, 40)}" ${el.getAttribute('data-testid') ?? ''}`.trim(),
      isBody: false,
      // A text field shows focus in its border.
      ring: (style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) > 0) || style.boxShadow !== 'none' || el.tagName === 'INPUT',
      inView: box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth,
    }
  })

/** Tabs from where focus is until it comes round again. Returns each stop's fault. */
async function tabThrough(ctx: CheckContext, screen: string): Promise<string[]> {
  const faults: string[] = []
  await ctx.page.evaluate(() => {
    ;(window as unknown as { keyStops: Set<Element> }).keyStops = new Set()
  })
  let count = 0
  let left = false
  for (; count < MOST_STOPS; count += 1) {
    await ctx.page.keyboard.press('Tab')
    const stop = await stopNow(ctx)
    if (stop.isBody) {
      left = true
      break
    }
    const again = await ctx.page.evaluate(() => {
      const { keyStops } = window as unknown as { keyStops: Set<Element> }
      const el = document.activeElement
      if (el === null || keyStops.has(el)) return true
      keyStops.add(el)
      return false
    })
    if (again) {
      left = true
      break
    }
    if (!stop.ring) faults.push(`${screen}: no ring on ${stop.name}`)
    if (!stop.inView) faults.push(`${screen}: out of view, ${stop.name}`)
  }
  if (!left) faults.push(`${screen}: ${String(MOST_STOPS)} Tabs did not come round`)
  if (count < 3) faults.push(`${screen}: only ${String(count)} Tab stops`)
  ctx.info(`${screen} Tab stops`, String(count))
  return faults
}

/** Tabs to the control named `name`. */
async function tabTo(ctx: CheckContext, name: string | RegExp): Promise<void> {
  const target = ctx.page.getByRole('button', { name }).first()
  for (let i = 0; i < MOST_STOPS; i += 1) {
    if (await target.evaluate((el) => el === document.activeElement)) return
    await ctx.page.keyboard.press('Tab')
  }
  assert.fail(`Tab never reached ${String(name)}`)
}

/** Focus must be on something in the new screen, not on the page's body. */
async function focusKept(ctx: CheckContext, what: string): Promise<void> {
  const stop = await until(ctx, `focus after ${what}`, 10, async () => {
    const now = await stopNow(ctx)
    return now.isBody ? undefined : now
  })
  ctx.info(`focus after ${what}`, stop.name)
}

export default defineCheck({
  description: 'Find a project, open a run and come back by keyboard alone; Tab through every screen; a contrast theme; reduced motion',
  flags: ['--spec-dataset'],
  prepare,
  async run(ctx) {
    const { page } = ctx
    let project = ''
    let runId = ''

    await ctx.step('Tab reaches the galaxy, and a ring shows', async () => {
      await settled(ctx, ctx.timeoutSeconds)
      let tabs = 0
      while (!(await field(ctx)).focused) {
        assert.ok(tabs < MOST_STOPS, 'Tab never reached the galaxy')
        await page.keyboard.press('Tab')
        tabs += 1
      }
      const at = await onField(ctx, 'index')
      assert.ok((await stopNow(ctx)).ring, 'The galaxy has focus and no ring')
      ctx.info('Tabs to the galaxy', String(tabs))
      ctx.info('starts on', at.cursor ?? '')
      await ctx.screenshot('1-index-focus')
    })

    await ctx.step('arrows find a project by place, and say it once they rest', async () => {
      const seen = new Set<string | null>([(await field(ctx)).cursor])
      for (const key of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown']) {
        await press(ctx, key)
        seen.add((await field(ctx)).cursor)
      }
      assert.ok(seen.size >= 3, `Six arrows reached ${String(seen.size)} projects`)
      await page.waitForTimeout(SAID_MS)
      const { said, cursor } = await field(ctx)
      assert.match(said, /, .*\d runs?, .*estimated cost/, `The live region says ${JSON.stringify(said)}`)
      const listed = await page.getByTestId('galaxy-list').getByRole('button').allTextContents()
      assert.ok(listed.includes(said), 'The list behind the canvas and the live region differ')
      ctx.info('says', said)
      project = cursor ?? ''
      await ctx.screenshot('2-index-project')
    })

    await ctx.step('Enter opens the project, arrows find a run with its card, Enter opens it', async () => {
      await page.keyboard.press('Enter')
      const first = await onField(ctx, 'project')
      assert.equal(await hash(ctx), `#/project/${project}`)
      for (const key of ['ArrowRight', 'ArrowDown', 'ArrowDown', 'ArrowLeft']) await press(ctx, key)
      await page.waitForTimeout(SAID_MS)
      const at = await field(ctx)
      assert.equal(at.hovered, at.cursor)
      assert.equal(at.tooltips, 1, 'No card for the run')
      assert.match(at.said, /estimated cost/)
      ctx.info('newest run, then', `${first.cursor === at.cursor ? 'the same run' : 'another run'}: ${at.said}`)
      runId = at.cursor ?? ''
      await ctx.screenshot('3-project-run')
      await page.keyboard.press('Enter')
      await page.getByTestId('screen-record').getByRole('grid').first().waitFor()
      assert.equal(await hash(ctx), `#/run/${runId}`)
      await focusKept(ctx, 'opening a run')
      await ctx.screenshot('4-record')
    })

    await ctx.step('Escape comes back to the same run, then to the same project', async () => {
      await page.keyboard.press('Escape')
      assert.equal((await onField(ctx, 'project')).cursor, runId)
      await page.keyboard.press('Escape')
      assert.equal((await onField(ctx, 'index')).cursor, project)
    })

    const faults: string[] = []
    /** The Record page's own, which another change owns: told, not failed. */
    const recordFaults: string[] = []
    await ctx.step('Tab goes through every screen and out of each', async () => {
      faults.push(...await tabThrough(ctx, 'Index'))
      await tabTo(ctx, /Search runs, files/)
      await page.keyboard.press('Enter')
      await page.getByRole('dialog').waitFor()
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({ state: 'detached' })
      assert.match((await stopNow(ctx)).name, /Search runs/, 'Closing the search lost focus')

      while (!(await field(ctx)).focused) await page.keyboard.press('Tab')
      await page.keyboard.press('Enter')
      await onField(ctx, 'project')
      faults.push(...await tabThrough(ctx, 'Project'))
      await tabTo(ctx, 'Compare periods')
      await page.keyboard.press('Enter')
      await compareDrawn(ctx)
      await focusKept(ctx, 'opening Compare')
      faults.push(...await tabThrough(ctx, 'Compare'))
      await page.keyboard.press('Escape')
      await until(ctx, 'focus back on Compare periods', 20, async () => ((await stopNow(ctx)).name.includes('Compare periods') ? true : undefined))

      while (!(await field(ctx)).focused) await page.keyboard.press('Tab')
      await page.keyboard.press('Enter')
      await page.getByTestId('screen-record').getByRole('grid').first().waitFor()
      recordFaults.push(...await tabThrough(ctx, 'Record'))
      await tabTo(ctx, 'Did it ship?')
      await page.keyboard.press('Enter')
      await page.getByTestId('screen-delivery').waitFor()
      await page.getByTestId('delivery-why').first().waitFor()
      await focusKept(ctx, 'opening Did it ship?')
      faults.push(...await tabThrough(ctx, 'Did it ship?'))
      await page.keyboard.press('Escape')
      await page.getByTestId('screen-record').waitFor()
      await page.keyboard.press('Escape')
      await onField(ctx, 'project')
      await page.keyboard.press('Escape')
      await onField(ctx, 'index')

      await tabTo(ctx, /^Sources \(/)
      await page.keyboard.press('Enter')
      await page.getByTestId('screen-sources').getByRole('grid').first().waitFor()
      await focusKept(ctx, 'opening Sources')
      faults.push(...await tabThrough(ctx, 'Sources'))
      ctx.info('Record page', recordFaults.length === 0 ? 'no fault' : recordFaults.join('; '))
      assert.deepEqual(faults, [])
    })

    await ctx.step('reduced motion: a snap lands on its first frame', async () => {
      await page.keyboard.press('Escape')
      await page.getByTestId('screen-index').waitFor()
      await page.emulateMedia({ reducedMotion: 'reduce' })
      while (!(await field(ctx)).focused) await page.keyboard.press('Tab')
      await page.keyboard.press('Enter')
      await onField(ctx, 'project')
      const ms = await page.evaluate(() => {
        const moves = performance.getEntriesByName('runs:camera-move') as PerformanceMark[]
        const last = moves.findLast((m) => (m.detail as { via: string }).via === 'enter')
        return (last?.detail as { frames?: number } | undefined)?.frames ?? null
      })
      assert.ok(ms !== null && ms <= 1, `The snap took ${String(ms)} frames`)
      await page.emulateMedia({ reducedMotion: 'no-preference' })
      await page.keyboard.press('Escape')
      await onField(ctx, 'index')
    })

    await ctx.step('a contrast theme keeps every screen readable', async () => {
      await page.emulateMedia({ forcedColors: 'active' })
      await page.waitForTimeout(500)
      await press(ctx, 'ArrowRight')
      await ctx.screenshot('5-contrast-index')
      await page.keyboard.press('Enter')
      await onField(ctx, 'project')
      await press(ctx, 'ArrowRight')
      await ctx.screenshot('6-contrast-project')
      await page.keyboard.press('Enter')
      await page.getByTestId('screen-record').getByRole('grid').first().waitFor()
      await page.waitForTimeout(500)
      await ctx.screenshot('7-contrast-record')
      await page.keyboard.press('Escape')
      await onField(ctx, 'project')
      await tabTo(ctx, 'Compare periods')
      await page.keyboard.press('Enter')
      await compareDrawn(ctx)
      await ctx.screenshot('8-contrast-compare')
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      await page.getByTestId('screen-index').waitFor()
      await tabTo(ctx, /^Sources \(/)
      await page.keyboard.press('Enter')
      await page.getByTestId('screen-sources').getByRole('grid').first().waitFor()
      await press(ctx, 'Tab')
      await ctx.screenshot('9-contrast-sources')
      await page.emulateMedia({ forcedColors: 'none' })
    })
  },
})
