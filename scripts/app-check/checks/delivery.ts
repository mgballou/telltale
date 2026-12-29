/// <reference lib="dom" />
// `delivery`: from the start screen to "Did it ship?", over made-up logs.
//
//   node scripts/app-check.mjs delivery
//   node scripts/app-check.mjs delivery --film --record 25     for a recording
//
// The profile starts with a change that a review refused and a change that was merged and never
// used. The check reads "Not shipped", opens the run behind the broken handoff and comes back. It
// then writes the logs of a fix, rescans from Sources, records that the fix was used and reads
// "Shipped". Last it opens the merged change and reads "Unknown". Any other answer fails it.
//
// Without `--film` it also times three clicks on "Did it ship?" to the answer being in the page.
// With `--film` it holds each answer, draws a pointer and captions, and leaves out the detour into
// the run behind the broken handoff.

import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { Locator } from 'playwright-core'

import { pickRange, settled } from '../../app-check-m2/index.ts'
import { defineCheck } from '../check-api.ts'
import type { CheckContext } from '../check-api.ts'
import { openProject } from './project-shell.ts'

type Status = 'shipped' | 'not-shipped' | 'unknown'

const HEADING: Readonly<Record<Status, string>> = { shipped: 'Shipped', 'not-shipped': 'Not shipped', unknown: 'Unknown' }
/** How long a recording stays on each answer. */
const HOLD_MS = 4000
const LAST_HOLD_MS = 5500
const TIMINGS = 3

/** The runs the sample writer makes, by the ids in its logs. */
const made = (runner: 'claude_code' | 'codex', n: number): string => `${runner}:00000000-0000-4000-8000-000000000${String(n)}`
const WRITER = made('claude_code', 701)
const REFUSER = made('claude_code', 702)
const CHECKER = made('claude_code', 704)
const MERGED = made('claude_code', 711)

/**
 * The sample writer imports `agent-logs` through a workspace link, which Windows Node cannot
 * follow from WSL. It takes only `runId` from it, which hands back the string, so this hook
 * answers that one import itself.
 */
const RUN_ID_ONLY = 'data:text/javascript,export const runId = (id) => id'
const HOOK = `data:text/javascript,${encodeURIComponent(`import { registerHooks } from 'node:module'
registerHooks({ resolve: (name, context, next) => name === 'agent-logs' ? { url: ${JSON.stringify(RUN_ID_ONLY)}, shortCircuit: true } : next(name, context) })`)}`

/** The made-up goals of the delivery tests, as files. `--fixed` adds the correction and its trial. */
function writeLogs(profile: string, ...options: readonly string[]): void {
  const writer = fileURLToPath(new URL('../../app-check-m2/delivery-corpus.ts', import.meta.url))
  const wrote = spawnSync(process.execPath, ['--import', HOOK, writer, '--out', join(profile, 'logs'), ...options], { encoding: 'utf8' })
  if (wrote.status !== 0) throw new Error(`The sample logs were not written: ${wrote.stderr.trim()}`)
}

/** A saved source list, so the app reads these folders and looks for no others. */
export function prepareWith(profile: string, ...options: readonly string[]): void {
  writeLogs(profile, ...options)
  const source = (runner: 'claude' | 'codex') => ({
    id: '', rootPath: join(profile, 'logs', runner), runner: runner === 'claude' ? 'claude_code' : 'codex',
    label: 'Sample logs', host: { kind: 'windows' }, addedAt: Date.now(), lastScannedAt: null,
  })
  mkdirSync(join(profile, 'config'), { recursive: true })
  writeFileSync(join(profile, 'config', 'sources.json'), `${JSON.stringify({ format: 1, sources: [source('claude'), source('codex')] }, null, 2)}\n`)
}

/** A dot that follows the mouse and swells on a press. For recordings: the capture shows no pointer. */
function drawPointer(): void {
  const dot = document.createElement('div')
  dot.setAttribute('aria-hidden', 'true')
  dot.style.cssText = 'position:fixed;left:-40px;top:-40px;width:20px;height:20px;margin:-10px 0 0 -10px;border-radius:50%;border:2px solid #fff;background:rgba(255,255,255,.3);box-shadow:0 0 0 1px rgba(0,0,0,.6);pointer-events:none;z-index:2147483647;transition:transform .15s'
  document.body.append(dot)
  window.addEventListener('pointermove', (event) => {
    dot.style.left = `${String(event.clientX)}px`
    dot.style.top = `${String(event.clientY)}px`
  }, { capture: true })
  window.addEventListener('pointerdown', () => { dot.style.transform = 'scale(1.8)' }, { capture: true })
  window.addEventListener('pointerup', () => { dot.style.transform = '' }, { capture: true })
}

/** A line saying what is happening, in a color the app does not use, so it reads as a caption. */
function drawCaption(text: string): void {
  let caption = document.getElementById('check-caption')
  if (caption === null) {
    caption = document.createElement('div')
    caption.id = 'check-caption'
    caption.setAttribute('aria-hidden', 'true')
    caption.style.cssText = 'position:fixed;left:50%;top:4px;transform:translateX(-50%);padding:6px 16px;border-radius:6px;background:#ffe14d;color:#111;font:600 19px/24px system-ui,sans-serif;white-space:nowrap;pointer-events:none;z-index:2147483646'
    document.body.append(caption)
  }
  caption.textContent = text
}

export interface ShownFigure {
  readonly label: string
  readonly value: string
}

/** What the totals panel must read when no log in the goal holds usage and nothing has shipped. */
const NOTHING_MEASURED: readonly ShownFigure[] = [
  { label: 'Est. $', value: 'Unknown' },
  { label: 'Tokens', value: 'Unknown' },
  { label: 'Est. $ for each delivery', value: 'Undefined' },
]

/**
 * Fails unless each figure nobody measured says so. It names the figures, since a zero elsewhere
 * in the panel can be true: no retries, no time waited.
 */
export function assertNothingMeasured(shown: readonly ShownFigure[]): void {
  for (const { label, value } of NOTHING_MEASURED) {
    const got = shown.find((figure) => figure.label === label)?.value ?? 'nothing'
    assert.equal(got, value, `A figure nobody measured: "${label}" reads ${got}, expected ${value}`)
  }
}

export default defineCheck({
  description: 'Ask "Did it ship?" from the start screen over made-up logs and check all three answers',
  flags: ['--film'],
  prepare: (profile) => { prepareWith(profile) },
  async run(ctx: CheckContext) {
    const { page } = ctx
    const film = ctx.args.includes('--film')
    const hold = async (ms: number): Promise<void> => {
      if (film) await page.waitForTimeout(ms)
    }
    const say = async (text: string): Promise<void> => {
      if (film) await page.evaluate(drawCaption, text)
    }
    /** `across` is where on the target to stop: 0.5 is its middle. */
    const point = async (target: Locator, across = 0.5): Promise<void> => {
      if (!film) return
      await target.scrollIntoViewIfNeeded()
      const box = await target.boundingBox()
      if (box === null) throw new Error('Nothing to point at')
      await page.mouse.move(box.x + box.width * across, box.y + box.height / 2, { steps: 18 })
      await hold(250)
    }
    const press = async (target: Locator): Promise<void> => {
      await point(target)
      await target.click()
    }

    /** Moves the pointer into the right margin, off the words. */
    const park = async (): Promise<void> => {
      if (!film) return
      const { width, height } = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
      await page.mouse.move(width - 60, height / 3, { steps: 12 })
    }

    const screenDelivery = page.getByTestId('screen-delivery')
    const ship = page.getByRole('button', { name: 'Did it ship?', exact: true })
    const breadcrumb = (name: string) => page.getByTestId('topbar-breadcrumb').getByRole('button', { name, exact: true })
    const route = () => page.evaluate(() => decodeURIComponent(location.hash))

    /** Waits for the screen to give this answer, in its heading and its state. */
    const reads = async (status: Status): Promise<string> => {
      try {
        await page.locator(`[data-testid="screen-delivery"][data-state="${status}"]`).waitFor()
        await screenDelivery.getByRole('heading', { level: 1, name: HEADING[status], exact: true }).waitFor()
      } catch {
        const got = await screenDelivery.getByTestId('delivery-answer').textContent().catch(() => null)
        throw new Error(`Expected ${HEADING[status]}, the screen reads ${got ?? 'no answer'}`)
      }
      const why = await screenDelivery.getByTestId('delivery-why').textContent() ?? ''
      ctx.info(HEADING[status], why)
      return why
    }

    const openRun = async (runId: string, wait = 200): Promise<void> => {
      await openProject(ctx, 'double-click')
      await hold(wait)
      await press(page.locator(`[aria-label="Runs"] tr[data-row-id="${runId}"]`))
      await ship.waitFor()
    }

    if (film) await page.evaluate(drawPointer)

    await ctx.step('the start screen holds the four sample runs and no others', async () => {
      await page.getByTestId('screen-index').waitFor()
      await say('Did the finished work ship? Open its run and ask.')
      await pickRange(ctx, 'All')
      await settled(ctx, ctx.timeoutSeconds)
      await openRun(WRITER)
      const runs = await page.evaluate(() => ((performance.getEntriesByName('runs:project-page').at(-1) as PerformanceMark).detail as { totals: { runCount: number } }).totals.runCount)
      assert.equal(runs, 4, 'The project holds runs this check did not write')
    })

    if (!film) {
      await ctx.step('time from the click to the answer', async () => {
        for (let i = 1; i <= TIMINGS; i += 1) {
          await page.evaluate(() => {
            performance.clearMarks('check:ship-click')
            performance.clearMarks('runs:delivery-page')
            window.addEventListener('click', () => { performance.mark('check:ship-click') }, { capture: true, once: true })
          })
          await ship.click()
          const handle = await page.waitForFunction(() => {
            const click = performance.getEntriesByName('check:ship-click').at(-1)
            const answer = performance.getEntriesByName('runs:delivery-page').at(-1)
            return click && answer ? { ms: answer.startTime - click.startTime } : null
          })
          const value = await handle.jsonValue()
          assert.ok(value !== null)
          ctx.timing(`click to answer ${String(i)}`, Math.round(value.ms))
          await reads('not-shipped')
          await page.keyboard.press('Escape')
          await ship.waitFor()
        }
      })
    }

    await ctx.step('a refused change with no follow-up reads Not shipped', async () => {
      await press(ship)
      assert.match(await reads('not-shipped'), /asked for changes to attempt 1/)
      await say('A review asked for changes. Nobody followed up.')
      await park()
      const broken = screenDelivery.getByTestId('delivery-broken')
      assert.match(await broken.textContent() ?? '', /First broken handoff.*No correction followed the review/)
      await ctx.screenshot('delivery-not-shipped')
      await hold(HOLD_MS)
    })

    if (!film) {
      await ctx.step('the run behind the broken handoff opens, and Escape comes back', async () => {
        await press(screenDelivery.getByTestId('delivery-broken').getByRole('button'))
        await page.getByTestId('screen-record').waitFor()
        assert.equal(await route(), `#/run/${REFUSER}`, 'The broken handoff opened another run')
        await page.keyboard.press('Escape')
        await reads('not-shipped')
        assert.equal(await route(), `#/delivery/${WRITER}`)
      })
    }

    await ctx.step('a fix arrives, and unused it reads Unknown', async () => {
      writeLogs(ctx.profile, '--fixed')
      await say('Later, a fix is pushed. Rescan the logs.')
      await press(page.getByTestId('topbar-sources').getByRole('button'))
      await press(page.getByRole('button', { name: 'Rescan all', exact: true }))
      await hold(2000)
      await page.goBack()
      await reads('unknown')
      await say('The fix is in. Nothing yet shows that anyone used it.')
      await park()
      assert.match(await screenDelivery.getByTestId('delivery-broken').textContent() ?? '', /First unproven handoff/)
      await ctx.screenshot('delivery-fix-unused')
      await hold(2500)
    })

    await ctx.step('recording that the fix was used reads Shipped', async () => {
      const where = screenDelivery.getByRole('combobox', { name: /^Where/ })
      await say('A later run used the fix. Record that it worked.')
      if (film) await where.evaluate((el) => { el.scrollIntoView({ block: 'center', behavior: 'smooth' }) })
      await hold(700)
      await point(where, 0.93)
      await where.selectOption(CHECKER)
      await hold(2500)
      await press(screenDelivery.getByRole('button', { name: 'Record it', exact: true }))
      await reads('shipped')
      assert.equal(await screenDelivery.getByTestId('delivery-broken').count(), 0, 'A handoff is still marked')
      assert.equal(await screenDelivery.getByTestId('delivery-step').count(), 4)
      const inView = await screenDelivery.getByTestId('delivery-answer').evaluate((el) => {
        const box = el.getBoundingClientRect()
        return box.top >= (el.closest('main')?.getBoundingClientRect().top ?? 0) && box.bottom <= innerHeight
      })
      ctx.info('the new answer is on screen after recording', inView ? 'yes' : 'no')
      if (film) await screenDelivery.getByTestId('delivery-answer').evaluate((el) => { el.closest('main')?.scrollTo({ top: 0, behavior: 'smooth' }) })
      await hold(500)
      // Only now is the new heading on screen.
      await say('Now it reads Shipped.')
      await park()
      await hold(500)
      await ctx.screenshot('delivery-shipped')
      await hold(LAST_HOLD_MS)
    })

    await ctx.step('a merged change nobody used reads Unknown', async () => {
      await say('Another change: merged, but never used.')
      await press(breadcrumb('All projects'))
      await page.getByTestId('screen-index').waitFor()
      await openRun(MERGED, 900)
      await press(ship)
      assert.match(await reads('unknown'), /merged, which is not a use/)
      await say('A merge is not a use, so: Unknown.')
      const text = await screenDelivery.textContent() ?? ''
      assert.doesNotMatch(text, /\$0|(^|\D)0 tok/, 'A figure nobody measured reads as zero')
      assertNothingMeasured(await screenDelivery.getByTestId('delivery-figure').evaluateAll((figures) =>
        figures.map((el) => ({ label: el.getAttribute('data-label') ?? '', value: el.querySelector('dd')?.textContent ?? '' }))))
      await park()
      await ctx.screenshot('delivery-unknown')
      await hold(LAST_HOLD_MS)
    })
  },
})
