/// <reference lib="dom" />

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Relative paths: Windows Node cannot follow the Linux link pnpm puts in node_modules.
import { PACKAGE_NAME } from '../../../packages/agent-logs/dist/package-name.js'
import { PRICES_VERSION } from '../../../packages/agent-logs/dist/pricing.js'
import readerPackage from '../../../packages/agent-logs/package.json' with { type: 'json' }
import appPackage from '../../../apps/runs/package.json' with { type: 'json' }
import { APP_NAME } from '../../../apps/runs/src/app-name.ts'
import desktopConfig from '../../../apps/runs/src-tauri/tauri.conf.json' with { type: 'json' }
import { defineCheck } from '../check-api.ts'

export default defineCheck({
  description: 'Open About from Sources and check the app, reader and price list versions.',
  prepare(profile) {
    mkdirSync(join(profile, 'config'), { recursive: true })
    writeFileSync(join(profile, 'config', 'sources.json'), '{"format":1,"sources":[]}\n')
  },
  async run(ctx) {
    const { page } = ctx
    const appVersion = appPackage.version
    const timeout = ctx.timeoutSeconds * 1000

    await ctx.step('open About from the Sources footer', async () => {
      await page.getByTestId('topbar-sources').getByRole('button').click({ timeout })
      await page.getByTestId('screen-sources').locator('footer').getByRole('button', { name: `v${appVersion}`, exact: true }).click({ timeout })
    })

    await ctx.step('verify the app, reader and price list versions', async () => {
      if (appVersion !== desktopConfig.version) throw new Error('The app and desktop versions differ')
      const dialog = page.getByRole('dialog', { name: `About ${APP_NAME}`, exact: true })
      await dialog.waitFor({ timeout })
      const details = [
        ['App', APP_NAME],
        ['App version', appVersion],
        ['Reader', `${PACKAGE_NAME} ${readerPackage.version}`],
        ['Price list', PRICES_VERSION],
      ] as const
      for (const [label, value] of details) {
        const row = dialog.locator('dl > div').filter({ has: page.locator('dt').and(page.getByText(label, { exact: true })) })
        const actual = await row.locator('dd').textContent({ timeout })
        if (actual !== value) throw new Error(`${label}: got ${actual}, expected ${value}`)
      }
      await ctx.screenshot('about')
    })
  },
})
