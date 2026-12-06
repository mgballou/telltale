/// <reference lib="dom" />
// `gallery`: open the primitives gallery, force each hover and focus cell over CDP, prove
// every state paints its token, screenshot each section and both modals, and run the keyboard
// checks: the Tab order, Enter and Space on a button, arrow keys across tabs, and Esc closing a
// Modal with focus back on its opener.

import {
  BUTTON_ROWS,
  GALLERY_ROUTE,
  GALLERY_SECTIONS,
  buttonId,
  expectedTabOrder,
  forcedStates,
} from '../../../apps/runs/src/routes/gallery-ids.ts'
import { ALL_TOKENS } from '../../../apps/runs/src/tokens/tokens.ts'
import { defineCheck } from '../check-api.ts'

interface Painted {
  readonly background: string
  readonly border: string
  readonly color: string
  readonly opacity: string
  readonly outline: string
}

/** A token's hex value as getComputedStyle writes a color. */
function rgb(token: string): string {
  const value = ALL_TOKENS.find((t) => t.name === token)?.value
  if (value === undefined || !/^#[0-9a-f]{6}$/i.test(value)) throw new Error(`No hex token ${token}`)
  const n = Number.parseInt(value.slice(1), 16)
  return `rgb(${String((n >> 16) & 255)}, ${String((n >> 8) & 255)}, ${String(n & 255)})`
}

function expectEqual(what: string, got: string, want: string): void {
  if (got !== want) throw new Error(`${what}: got ${got}, expected ${want}`)
}

export default defineCheck({
  description: 'Open #/gallery, force and verify every primitive state, screenshot each section, run the keyboard checks.',
  async run(ctx) {
    const { page } = ctx
    const wait = ctx.timeoutSeconds * 1000

    const settle = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))

    async function paint(selector: string): Promise<Painted> {
      return page.locator(selector).first().evaluate((el) => {
        const s = getComputedStyle(el)
        return {
          background: s.backgroundColor,
          border: s.borderTopColor,
          color: s.color,
          opacity: s.opacity,
          outline: `${s.outlineStyle} ${s.outlineWidth} ${s.outlineColor}`,
        }
      })
    }

    async function focusedGalleryId(): Promise<string> {
      return page.evaluate(() => {
        const el = document.activeElement
        const id = el?.closest('[data-gallery-id]')?.getAttribute('data-gallery-id')
        return id ?? `(${el?.tagName.toLowerCase() ?? 'none'})`
      })
    }

    async function focusedText(): Promise<string> {
      return page.evaluate(() => document.activeElement?.textContent?.trim() ?? '')
    }

    const btn = (row: string, state: Parameters<typeof buttonId>[1]) => `[data-gallery-id="${buttonId(row, state)}"] > button`

    await ctx.step('open the gallery route', async () => {
      await page.waitForLoadState('load', { timeout: wait })
      await page.getByTestId('app-name').waitFor({ state: 'visible', timeout: wait })
      await page.evaluate((route) => {
        window.location.hash = route
      }, GALLERY_ROUTE)
      await page.getByTestId('gallery').waitFor({ state: 'visible', timeout: wait })
      await page.evaluate(() => document.fonts.ready.then(() => undefined))
      ctx.info('route', await page.evaluate(() => window.location.href))
      // The shell's top bar has controls; none of them may lead to the gallery.
      const topbarLinks = await page
        .getByTestId('app-topbar')
        .locator('a, button')
        .evaluateAll((els) => els.filter((el) => /gallery/i.test(`${el.textContent} ${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('href') ?? ''}`)).length)
      if (topbarLinks !== 0) throw new Error(`The top bar holds ${String(topbarLinks)} controls to the gallery; it must stay out of it`)
    })

    await ctx.step('real hover repaints a button', async () => {
      const selector = btn('add', 'default')
      const before = await paint(selector)
      await page.locator(selector).hover()
      await settle()
      const during = await paint(selector)
      const media = await page.locator(selector).evaluate((el) => ({
        hoverMedia: matchMedia('(hover: hover)').matches,
        anyHover: matchMedia('(any-hover: hover)').matches,
        pointerFine: matchMedia('(pointer: fine)').matches,
        matchesHover: el.matches(':hover'),
      }))
      ctx.info('pointer media', JSON.stringify(media))
      expectEqual('default fill', before.background, rgb('--rx-bg-panel'))
      expectEqual('hover fill (real pointer)', during.background, rgb('--rx-bg-hover'))
      expectEqual('hover border (real pointer)', during.border, rgb('--rx-border-strong'))
      await page.mouse.move(2, 2)
      await settle()
      ctx.info('real hover', `${before.background} -> ${during.background}`)
    })

    await ctx.step('force the hover and focus cells over CDP', async () => {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('DOM.enable')
      await cdp.send('CSS.enable')
      const { root } = await cdp.send('DOM.getDocument', { depth: -1 })
      let forced = 0
      for (const f of forcedStates()) {
        const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: f.selector })
        if (nodeIds.length !== 1) throw new Error(`${f.selector} matched ${String(nodeIds.length)} elements`)
        await cdp.send('CSS.forcePseudoState', { nodeId: nodeIds[0] ?? 0, forcedPseudoClasses: [f.pseudo] })
        forced += 1
      }
      // The session stays open so the forced states hold through the screenshots.
      await settle()
      ctx.info('forced states', String(forced))
    })

    await ctx.step('every Button state paints its tokens', async () => {
      for (const row of BUTTON_ROWS) {
        const base = await paint(btn(row.id, 'default'))
        const hover = await paint(btn(row.id, 'hover'))
        const focus = await paint(btn(row.id, 'focus'))
        const active = await paint(btn(row.id, 'active'))
        const disabled = await paint(btn(row.id, 'disabled'))
        const fill = row.variant === 'ghost' ? 'rgba(0, 0, 0, 0)' : rgb('--rx-bg-panel')
        expectEqual(`${row.id} default fill`, base.background, fill)
        expectEqual(`${row.id} default border`, base.border, rgb('--rx-border'))
        expectEqual(`${row.id} default text`, base.color, rgb('--rx-fg'))
        expectEqual(`${row.id} hover fill`, hover.background, rgb('--rx-bg-hover'))
        expectEqual(`${row.id} hover border`, hover.border, row.variant === 'danger' ? rgb('--rx-bad') : rgb('--rx-border-strong'))
        if (row.variant === 'danger') expectEqual(`${row.id} hover text`, hover.color, rgb('--rx-bad'))
        expectEqual(`${row.id} focus ring`, focus.outline, `solid 2px ${rgb('--rx-focus-ring')}`)
        expectEqual(`${row.id} active border`, active.border, rgb('--rx-fg'))
        expectEqual(`${row.id} disabled opacity`, disabled.opacity, '0.45')
        const loading = page.locator(btn(row.id, 'loading'))
        const busy = await loading.getAttribute('aria-busy')
        const spinner = await loading.locator('[data-slot="button-spinner"]').count()
        if (busy !== 'true' || spinner !== 1 || !(await loading.isDisabled())) {
          throw new Error(`${row.id} loading: aria-busy=${String(busy)}, spinner=${String(spinner)}`)
        }
      }
      const sizes = await page.evaluate(() =>
        ['add', 'speed', 'pause', 'close'].map((id) => {
          const b = document.querySelector(`[data-gallery-id="btn-${id}-default"] > button`)
          const r = b?.getBoundingClientRect()
          return `${id} ${String(r?.width.toFixed(0))}x${String(r?.height.toFixed(0))}`
        }),
      )
      const text = await page.locator(btn('sources', 'default')).textContent()
      expectEqual('trailing count', text ?? '', 'Sources (4)')
      ctx.info('button sizes', sizes.join(', '))
    })

    await ctx.step('every Badge tone and KeyHint variant paints its tokens', async () => {
      const tones: [string, string][] = [
        ['unpriced', '--rx-fg-dim'],
        ['scanning…', '--rx-fg-dim'],
        ['ok', '--rx-fg'],
        ['7 malformed lines', '--rx-warn'],
        ['missing folder', '--rx-bad'],
        ['+18', '--rx-good'],
      ]
      const painted = new Map(
        await page.evaluate(() =>
          [...document.querySelectorAll('[data-slot="badge"]')].map((el) => [el.textContent, getComputedStyle(el).color] as const),
        ),
      )
      for (const [label, token] of tones) expectEqual(`badge ${label}`, String(painted.get(label)), rgb(token))
      const escHover = await paint('[data-gallery-id="kh-esc-hover"] > button')
      expectEqual('Esc hover border', escHover.border, rgb('--rx-border-strong'))
      expectEqual('Esc hover text', escHover.color, rgb('--rx-fg'))
      const escFocus = await paint('[data-gallery-id="kh-esc-focus"] > button')
      expectEqual('Esc focus ring', escFocus.outline, `solid 2px ${rgb('--rx-focus-ring')}`)
      const snap = await paint('[data-slot="key-hint"][data-variant="snapBadge"]')
      expectEqual('snapBadge border', snap.border, rgb('--rx-focus-ring'))
      const hud = await paint('[data-slot="key-hint"][data-variant="hud"]')
      // --rx-bg-bar at 85%, rgba(17, 19, 24, 0.85); Chromium writes color-mix as color(srgb ...).
      if (!/(?:0\.85\)|\/ 0\.85\))$/.test(hud.background)) throw new Error(`hud fill is ${hud.background}, expected bar at 0.85`)
      ctx.info('hud fill', hud.background)
    })

    await ctx.step('every Tabs and Input state paints its tokens', async () => {
      const tab = (n: number) => `[data-gallery-id="tabs-states"] [role="tab"]:nth-child(${String(n)})`
      expectEqual('disabled tab text', (await paint(tab(1))).color, rgb('--rx-fg-muted'))
      expectEqual('hover tab text', (await paint(tab(2))).color, rgb('--rx-fg'))
      expectEqual('idle tab text', (await page.locator('[data-gallery-id="tabs-topbar"] [role="tab"]').first().evaluate((el) => getComputedStyle(el).color)), rgb('--rx-fg-dim'))
      const underline = await page.locator(tab(3)).evaluate((el) => {
        const after = getComputedStyle(el, '::after')
        return `${after.height} ${after.backgroundColor}`
      })
      expectEqual('selected tab underline', underline, `2px ${rgb('--rx-fg')}`)
      expectEqual('focused tab ring', (await paint(tab(4))).outline, `solid 2px ${rgb('--rx-focus-ring')}`)

      const input = (id: string) => `[data-gallery-id="${id}"] > input`
      const base = await paint(input('in-md-default'))
      expectEqual('input fill', base.background, rgb('--rx-bg-input'))
      expectEqual('input border', base.border, rgb('--rx-border'))
      expectEqual('input hover border', (await paint(input('in-md-hover'))).border, rgb('--rx-border-strong'))
      expectEqual('input focus border', (await paint(input('in-md-focus'))).border, rgb('--rx-focus-ring'))
      expectEqual('input disabled opacity', (await paint(input('in-md-disabled'))).opacity, '0.45')
      expectEqual('input invalid border', (await paint(input('in-md-invalid'))).border, rgb('--rx-bad'))
      const heights = await page.evaluate(() =>
        ['in-md-default', 'in-sm-default'].map(
          (id) => document.querySelector(`[data-gallery-id="${id}"] > input`)?.getBoundingClientRect().height ?? 0,
        ),
      )
      ctx.info('input heights (md, sm)', heights.join(', '))
    })

    for (const [i, section] of GALLERY_SECTIONS.entries()) {
      await ctx.step(`screenshot ${section}`, async () => {
        await page.getByTestId(section).evaluate((el) => {
          el.scrollIntoView({ block: 'start' })
        })
        await settle()
        await ctx.screenshot(`gallery-${String(i + 1)}-${section.replace('gallery-', '')}`)
      })
    }

    await ctx.step('Tab reaches each control in order', async () => {
      const expected = expectedTabOrder()
      await page.getByTestId('gallery').focus()
      const seen: string[] = []
      for (let i = 0; i < expected.length + 1; i += 1) {
        await page.keyboard.press('Tab')
        seen.push(await focusedGalleryId())
      }
      const got = seen.slice(0, expected.length)
      const first = got.findIndex((id, i) => id !== expected[i])
      if (first >= 0) {
        throw new Error(`Tab stop ${String(first + 1)} is ${String(got[first])}, expected ${String(expected[first])} (order so far: ${got.slice(0, first + 1).join(' ')})`)
      }
      if (expected.includes(seen[expected.length] ?? '')) throw new Error(`Tab wrapped back into the gallery early: ${String(seen[expected.length])}`)
      ctx.info('tab stops', `${String(expected.length)} in order, disabled and loading skipped, each tab list one stop`)
    })

    await ctx.step('Enter and Space press a button', async () => {
      const count = page.getByTestId('kb-press-count')
      await page.locator('[data-gallery-id="kb-press"] > button').focus()
      const before = Number(await count.textContent())
      await page.keyboard.press('Enter')
      await page.keyboard.press('Space')
      const after = Number(await count.textContent())
      if (after - before !== 2) throw new Error(`Enter then Space moved the count from ${String(before)} to ${String(after)}`)
      ctx.info('presses', `${String(before)} -> ${String(after)}`)
    })

    await ctx.step('arrow keys move between tabs', async () => {
      const value = (id: string) => page.getByTestId(`${id}-value`).textContent()
      await page.locator('[data-gallery-id="tabs-topbar"] [role="tab"][aria-selected="true"]').focus()
      const walk: string[] = [`start ${String(await value('tabs-topbar'))}`]
      for (const key of ['ArrowRight', 'ArrowRight', 'ArrowLeft', 'Home', 'End', 'ArrowLeft']) {
        await page.keyboard.press(key)
        // Radix moves roving focus in a setTimeout, and selection follows focus through a React
        // render; give both a few frames.
        await settle()
        const focused = await focusedText()
        let now = await value('tabs-topbar')
        for (let i = 0; i < 20 && now !== focused; i += 1) {
          await settle()
          now = await value('tabs-topbar')
        }
        if (now !== focused) throw new Error(`After ${key} the value is ${String(now)} but focus is on ${focused}`)
        walk.push(`${key} ${focused}`)
      }
      expectEqual('topbar walk', walk.join(', '), 'start 30d, ArrowRight All, ArrowRight 24h, ArrowLeft All, Home 24h, End All, ArrowLeft 30d')

      await page.locator('[data-gallery-id="tabs-states"] [role="tab"][aria-selected="true"]').focus()
      await page.keyboard.press('ArrowLeft')
      await settle()
      const skip1 = await focusedText()
      await page.keyboard.press('ArrowLeft')
      await settle()
      const skip2 = await focusedText()
      expectEqual('disabled tab skipped', `${skip1} ${skip2}`, '7d All')

      await page.locator('[data-gallery-id="tabs-drawer"] [role="tab"][aria-selected="true"]').focus()
      await page.keyboard.press('ArrowRight')
      await settle()
      expectEqual('drawer tabs', String(await value('tabs-drawer')), 'trends')
      await page.locator('[data-gallery-id="tabs-inline"] [role="tab"][aria-selected="true"]').focus()
      await page.keyboard.press('ArrowRight')
      await settle()
      expectEqual('inline tabs', String(await value('tabs-inline')), 'week')
      ctx.info('topbar walk', walk.join(', '))
    })

    await ctx.step('Esc closes a Modal and returns focus to its opener', async () => {
      const dialog = page.getByRole('dialog')
      await page.getByTestId('gallery-modal').evaluate((el) => {
        el.scrollIntoView({ block: 'start' })
      })
      await page.locator('[data-gallery-id="modal-open-add"] > button').focus()
      await page.keyboard.press('Enter')
      await dialog.waitFor({ state: 'visible', timeout: wait })
      expectEqual('aria-modal', String(await dialog.getAttribute('aria-modal')), 'true')
      expectEqual('dialog name', String(await dialog.getAttribute('aria-labelledby') !== null), 'true')
      const inside = await page.evaluate(() => document.querySelector('[role="dialog"]')?.contains(document.activeElement) ?? false)
      if (!inside) throw new Error('Focus did not move into the dialog')
      for (let i = 0; i < 5; i += 1) {
        await page.keyboard.press('Tab')
        const trapped = await page.evaluate(() => document.querySelector('[role="dialog"]')?.contains(document.activeElement) ?? false)
        if (!trapped) throw new Error(`Tab ${String(i + 1)} left the dialog`)
      }
      await page.locator('[data-slot="input"][aria-label="Folder path"]').focus()
      await settle()
      await ctx.screenshot('gallery-6-modal-add')
      const panel = await paint('[role="dialog"]')
      expectEqual('modal fill', panel.background, rgb('--rx-bg-panel'))
      expectEqual('modal border', panel.border, rgb('--rx-border'))
      const backdrop = await paint('[data-slot="modal-backdrop"]')
      expectEqual('modal backdrop', backdrop.background, 'rgba(11, 13, 17, 0.72)')
      // Centered by layout, which Chromium snaps to whole pixels when painting; a translate(-50%)
      // left the hairlines blurred across two rows.
      const transform = await page.locator('[role="dialog"]').evaluate((el) => getComputedStyle(el).transform)
      expectEqual('modal transform', transform, 'none')
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'detached', timeout: wait })
      await settle() // Radix restores focus in a setTimeout after the dialog unmounts.
      expectEqual('focus after Esc', await focusedGalleryId(), 'modal-open-add')

      await page.locator('[data-gallery-id="modal-open-remove"] > button').focus()
      await page.keyboard.press('Space')
      await dialog.waitFor({ state: 'visible', timeout: wait })
      await page.mouse.move(640, 600)
      await settle()
      await ctx.screenshot('gallery-7-modal-confirm')
      await page.mouse.click(8, 60)
      await settle()
      if (!(await dialog.isVisible())) throw new Error('A backdrop click closed the confirm, whose closeOnBackdrop is false')
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'detached', timeout: wait })
      await settle() // Radix restores focus in a setTimeout after the dialog unmounts.
      expectEqual('focus after Esc', await focusedGalleryId(), 'modal-open-remove')
      ctx.info('modals', 'Enter and Space opened, focus trapped over 5 Tabs, Esc closed both, focus back on each opener, backdrop click ignored on the confirm')
    })
  },
})
