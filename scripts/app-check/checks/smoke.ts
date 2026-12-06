// `smoke`: the app starts, shows its name, honors the scratch profile, and paints.

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { defineCheck } from '../check-api.ts'
import { APP_NAME } from '../../../apps/runs/src/app-name.ts'

export default defineCheck({
  description: 'Launch with a scratch profile, read the shell, screenshot it, report the time to first paint.',
  async run(ctx) {
    const { page } = ctx

    await ctx.step('shell shows the app name', async () => {
      const shown = await page.getByTestId('app-name').textContent()
      if (shown?.trim() !== APP_NAME) {
        throw new Error(`The top-left text is ${JSON.stringify(shown)}, expected ${JSON.stringify(APP_NAME)}`)
      }
      ctx.info('top-left text', JSON.stringify(shown.trim()))
    })

    await ctx.step('page title is the app name', async () => {
      const title = await page.title()
      if (title !== APP_NAME) {
        throw new Error(`document.title is ${JSON.stringify(title)}, expected ${JSON.stringify(APP_NAME)}`)
      }
    })

    await ctx.step('OS window title is the app name', () => {
      const title = ctx.windowTitle()
      if (title !== APP_NAME) {
        throw new Error(`The window title is ${JSON.stringify(title)}, expected ${JSON.stringify(APP_NAME)}`)
      }
      ctx.info('OS window title', JSON.stringify(title))
      return Promise.resolve()
    })

    await ctx.step('time to first paint', async () => {
      const ms = await ctx.msFromLaunchToMark('runs:first-paint')
      if (ms === null) throw new Error('The page never set the performance mark "runs:first-paint"')
      ctx.timing('first paint (launch to runs:first-paint)', ms)
      const fcp = await page.evaluate(
        () => performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null,
      )
      if (fcp !== null) ctx.timing('first-contentful-paint (page start to paint)', Math.round(fcp))
    })

    await ctx.step('app uses the scratch profile', async () => {
      // The profile line is on the readouts route, not the Sources screen.
      await page.evaluate("window.location.hash = '#/readouts'")
      const mode = await page.getByTestId('profile-mode').textContent()
      if (mode === null || !mode.includes(ctx.profile)) {
        throw new Error(`The app reports ${JSON.stringify(mode)}, expected a profile at ${ctx.profile}`)
      }
      for (const folder of ['config', 'data', 'webview2']) {
        if (!existsSync(join(ctx.profile, folder))) throw new Error(`Profile folder missing: ${folder}`)
      }
      ctx.info('profile', ctx.profile)
    })

    await ctx.step('screenshot', async () => {
      await ctx.screenshot('smoke')
    })
  },
})
