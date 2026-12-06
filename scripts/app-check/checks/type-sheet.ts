/// <reference lib="dom" />
// `type-sheet`: open the type sheet route, prove every token reaches the page and both
// bundled fonts load with the network off, and screenshot each part of the sheet.

import { ALL_TOKENS, MODEL_PALETTE, TOOL_PALETTE } from '../../../apps/runs/src/tokens/tokens.ts'
import { defineCheck } from '../check-api.ts'

const ROUTE = '#/type-sheet'
const FAMILIES = ['Inter', 'JetBrains Mono'] as const
const TAURI_HOSTS = new Set(['tauri.localhost', 'ipc.localhost'])

interface FontReport {
  readonly family: string
  readonly status: string
  readonly weight: string
}

interface ResourceReport {
  readonly name: string
  readonly initiatorType: string
}

export default defineCheck({
  description: 'Open the type sheet, match every token to the CSS, load both fonts offline, screenshot each section.',
  async run(ctx) {
    const { page } = ctx
    const wait = ctx.timeoutSeconds * 1000

    async function openSheet(): Promise<void> {
      // Wait for the shell first: setting the hash while the first load is still running loses the
      // page's script context when that load finishes.
      await page.waitForLoadState('load', { timeout: wait })
      await page.getByTestId('app-name').waitFor({ state: 'visible', timeout: wait })
      await page.evaluate((route) => {
        window.location.hash = route
      }, ROUTE)
      await page.getByTestId('type-sheet').waitFor({ state: 'visible', timeout: wait })
      await page.evaluate(() => document.fonts.ready.then(() => undefined))
    }

    async function loadedFaces(): Promise<FontReport[]> {
      return page.evaluate(() =>
        [...document.fonts].map((f) => ({
          family: f.family.replace(/["']/g, ''),
          status: f.status,
          weight: f.weight,
        })),
      )
    }

    function requireBothFonts(faces: FontReport[], when: string): void {
      for (const family of FAMILIES) {
        const loaded = faces.filter((f) => f.family === family && f.status === 'loaded')
        if (loaded.length === 0) {
          throw new Error(`${when}: no "${family}" face loaded (faces: ${JSON.stringify(faces)})`)
        }
      }
      const failed = faces.filter((f) => f.status === 'error')
      if (failed.length > 0) throw new Error(`${when}: font faces failed: ${JSON.stringify(failed)}`)
    }

    await ctx.step('open the type sheet route', async () => {
      await openSheet()
      ctx.info('route', await page.evaluate(() => window.location.href))
    })

    await ctx.step('every token is listed with its CSS value', async () => {
      const rows = await page.evaluate(() => {
        const root = getComputedStyle(document.documentElement)
        return [...document.querySelectorAll<HTMLElement>('[data-token]')].map((row) => {
          const name = row.dataset['token'] ?? ''
          return {
            name,
            shown: row.querySelector<HTMLElement>('[data-token-value]')?.textContent?.trim() ?? '',
            computed: root.getPropertyValue(name).trim(),
          }
        })
      })
      const listed = new Set(rows.map((r) => r.name))
      const missing = ALL_TOKENS.filter((t) => !listed.has(t.name)).map((t) => t.name)
      if (missing.length > 0) throw new Error(`Tokens missing from the sheet: ${missing.join(', ')}`)
      const wrong = rows.filter((r) => r.shown !== r.computed)
      if (wrong.length > 0) {
        throw new Error(`Sheet and CSS disagree: ${JSON.stringify(wrong.slice(0, 5))}`)
      }
      const expected = new Map<string, string>(ALL_TOKENS.map((t) => [t.name, t.value]))
      const drift = rows.filter((r) => expected.get(r.name) !== r.computed)
      if (drift.length > 0) throw new Error(`CSS differs from tokens.ts: ${JSON.stringify(drift.slice(0, 5))}`)
      ctx.info('tokens matched', `${String(rows.length)} of ${String(ALL_TOKENS.length)}`)
    })

    await ctx.step('the palettes paint their swatches', async () => {
      const painted = await page.evaluate(() => {
        const read = (id: string) =>
          [...document.querySelectorAll<HTMLElement>(`[data-testid="${id}"] .ts-dot`)].map(
            (dot) => getComputedStyle(dot).backgroundColor,
          )
        return { model: read('ts-model-palette'), tool: read('ts-tool-palette') }
      })
      if (painted.model.length !== MODEL_PALETTE.tokens.length || painted.tool.length !== TOOL_PALETTE.tokens.length) {
        throw new Error(`Swatch counts: ${JSON.stringify(painted)}`)
      }
      const chromaticModel = new Set(painted.model.slice(0, 5))
      const shared = painted.tool.slice(0, 5).filter((c) => chromaticModel.has(c))
      if (shared.length > 0) throw new Error(`Model and tool swatches share a color: ${shared.join(', ')}`)
      ctx.info('model swatches', painted.model.join(' '))
      ctx.info('tool swatches', painted.tool.join(' '))
    })

    await ctx.step('both bundled fonts load from the app', async () => {
      const faces = await loadedFaces()
      requireBothFonts(faces, 'online')
      const resources = await page.evaluate(() =>
        performance
          .getEntriesByType('resource')
          .map((e) => ({ name: e.name, initiatorType: (e as PerformanceResourceTiming).initiatorType })),
      )
      const origin = await page.evaluate(() => window.location.origin)
      const fonts = resources.filter((r: ResourceReport) => /\.(woff2?|ttf|otf)(\?|$)/i.test(r.name))
      // tauri.localhost serves the app's files and ipc.localhost carries Tauri commands; both stay in the process.
      const foreign = resources.filter((r: ResourceReport) => !TAURI_HOSTS.has(new URL(r.name).host))
      if (foreign.length > 0) throw new Error(`Requests left the app: ${JSON.stringify(foreign)}`)
      if (fonts.length === 0) throw new Error('The page fetched no font file')
      const offOrigin = fonts.filter((f) => !f.name.startsWith(`${origin}/`))
      if (offOrigin.length > 0) throw new Error(`Font files from outside the app: ${JSON.stringify(offOrigin)}`)
      ctx.info('font files fetched', fonts.map((f) => new URL(f.name).pathname).join(', '))
      ctx.info('loaded faces', faces.filter((f) => f.status === 'loaded').map((f) => `${f.family} ${f.weight}`).join(', '))
    })

    await ctx.step('fonts load with the network off', async () => {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Network.enable')
      await cdp.send('Network.emulateNetworkConditions', {
        offline: true,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      })
      try {
        await page.reload({ waitUntil: 'load', timeout: wait })
        await openSheet()
        const faces = await loadedFaces()
        requireBothFonts(faces, 'offline')
        const offline = await page.evaluate(() => navigator.onLine)
        ctx.info('offline reload', `navigator.onLine=${String(offline)}, faces loaded: ${String(faces.filter((f) => f.status === 'loaded').length)}`)
      } finally {
        await cdp.send('Network.emulateNetworkConditions', {
          offline: false,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput: -1,
        })
        await cdp.detach()
      }
    })

    const shots: [string, string][] = [
      ['ts-section-palettes', 'type-sheet-1-palettes'],
      ['ts-section-type', 'type-sheet-2-type-scale'],
      ['ts-section-graphite', 'type-sheet-3-graphite'],
      ['ts-section-tokens', 'type-sheet-4-tokens'],
    ]
    for (const [testId, name] of shots) {
      await ctx.step(`screenshot ${name}`, async () => {
        await page.getByTestId(testId).evaluate((el) => {
          el.scrollIntoView({ block: 'start' })
        })
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
        await ctx.screenshot(name)
      })
    }

    await ctx.step('screenshot the rest of the token table', async () => {
      await page.getByTestId('route-type-sheet').evaluate((el) => {
        el.scrollTop = el.scrollHeight
      })
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
      await ctx.screenshot('type-sheet-5-tokens-end')
    })
  },
})
