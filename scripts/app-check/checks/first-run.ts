import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { marksFrom, openReadouts, RUNNERS, SOURCES_CONFIG } from '../../app-check-m1/scan.ts'
import { openSources, readScreen } from '../../app-check-m1/sources.ts'
import { settled, until } from '../../app-check-m2/index.ts'
import { defineCheck } from '../check-api.ts'

export default defineCheck({
  description: 'Fresh WSL discovery, the first scan on the Index and removal across a reader restart.',
  async run(ctx) {
    const { page, timeoutSeconds } = ctx
    await ctx.step('launch shows the pending scan on the Index', async () => {
      await page.getByTestId('galaxy-prompt').getByText('Scanning logs…').waitFor({ timeout: timeoutSeconds * 1000 })
      await page.locator('[data-testid="topbar-sources"][data-dot="scanning"]').waitFor()
      if (await page.getByTestId('rail-cost').innerText() !== '—') throw new Error('Expected a pending cost')
    })
    await ctx.step('default folders feed the Index and drawn runs match getIndexView', async () => {
      const screen = await settled(ctx, timeoutSeconds)
      if (screen.hash !== '#/' || !screen.state?.dots) throw new Error('Expected dots on the Index')
      const saved = JSON.parse(readFileSync(join(ctx.profile, 'config', SOURCES_CONFIG), 'utf8')) as {
        sources: { runner: string; host: { kind: string } | null }[]
      }
      for (const runner of RUNNERS) {
        if (!saved.sources.some((s) => s.runner === runner && s.host?.kind === 'wsl')) throw new Error('Missing WSL default for ' + runner)
      }
      const frames = await marksFrom(ctx, 'runs:index-frame', 0)
      if (!frames.some((f) => f.detail['scanning'] === true && f.detail['dots'] === 0)) throw new Error('Missing initial empty scan frame')
      const strip = JSON.parse(await page.getByTestId('time-strip').getAttribute('data-state') ?? '{}') as { asOf: number }
      await openReadouts(ctx, 'index-readout')
      await page.getByTestId('index-asof').fill(String(strip.asOf))
      await page.getByTestId('index-times').fill('1')
      await page.getByTestId('index-run').click()
      const reply = await until(ctx, 'getIndexView', timeoutSeconds, async () => (await marksFrom(ctx, 'runs:index-reply', 0))[0])
      if (reply.detail['runs'] !== screen.state.dots) throw new Error('The field and the reader disagree')
    })
    await ctx.step('remove one folder and restart the reader in the same profile', async () => {
      await openSources(ctx)
      await page.getByTestId('source-path').first().waitFor()
      const { rows } = await readScreen(ctx)
      const first = rows[0]
      if (!first || rows.some((r) => r.state === 'error')) throw new Error('Missing or broken default')
      const row = page.locator('tr[data-row-id="' + first.id + '"]')
      await row.hover()
      await row.getByRole('button', { name: /^Remove / }).click()
      await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click()
      await row.waitFor({ state: 'detached' })
      await page.reload()
      await page.getByTestId('source-path').first().waitFor()
      const again = await readScreen(ctx)
      if (again.rows.length !== rows.length - 1 || again.rows.some((r) => r.id === first.id)) throw new Error('Removal did not survive restart')
    })
  },
})
