// `wsl-down`: a relaunch while WSL does not answer (the outage of 2 Dec, 9:49 PM, when
// `wsl.exe` failed 12 of 12 times for 15 minutes). The profile is the last `scan --cold`'s,
// with each source's host renamed to a distro that does not exist, so every `wsl.exe` the
// app starts fails as it did then. The Sources screen must still list each source with the
// runs it had, mark it unreadable, and never wait on WSL to show them.
//
//   node scripts/app-check.mjs scan --cold    once, to leave a profile to copy
//   node scripts/app-check.mjs wsl-down
//
// It prints counts and timings only.

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { defineCheck } from '../app-check/check-api.ts'
import { isRecord, seedWarmProfile, SOURCES_CONFIG, sleep } from './scan.ts'

export const MISSING_DISTRO = 'RunsCheckNoSuchDistro'

/** The saved list with every WSL source's host pointed at a distro that is not there. */
export function withMissingDistro(config: unknown): unknown {
  if (!isRecord(config) || !Array.isArray(config['sources'])) throw new Error('The saved source list has no sources')
  const sources: readonly unknown[] = config['sources']
  return {
    ...config,
    sources: sources.map((s) =>
      isRecord(s) && isRecord(s['host']) && s['host']['kind'] === 'wsl' ? { ...s, host: { ...s['host'], distro: MISSING_DISTRO } } : s,
    ),
  }
}

export default defineCheck({
  description: 'Relaunch while WSL does not answer: the saved sources show their runs at once, marked unreadable.',
  prepare(profile) {
    seedWarmProfile(profile, ['--warm'])
    const file = join(profile, 'config', SOURCES_CONFIG)
    writeFileSync(file, JSON.stringify(withMissingDistro(JSON.parse(readFileSync(file, 'utf8')))))
  },
  async run(ctx) {
    await ctx.step('the Sources screen lists the saved sources with their files', async () => {
      // The first page can still be loading; a hash change then lands in a context that goes away.
      for (let attempt = 1; ; attempt += 1) {
        try {
          await ctx.page.waitForLoadState('load')
          await ctx.page.evaluate("window.location.hash = '#/sources'")
          await ctx.page.getByText('Claude Code').first().waitFor({ timeout: 10_000 })
          return
        } catch (thrown) {
          if (attempt >= 5) throw thrown
          await sleep(500)
        }
      }
    })

    const paint = await ctx.msFromLaunchToMark('runs:first-paint')
    if (paint !== null) ctx.timing('process start to first paint', paint)

    const marked = await ctx.step('each source ends marked unreadable, its runs kept', async () => {
      const statuses = ctx.page.getByTestId('source-status')
      const deadline = Date.now() + 120_000
      for (;;) {
        const all = await statuses.evaluateAll((els) => els.map((e) => e.getAttribute('data-status') ?? ''))
        if (all.length === 3 && all.every((s) => s === 'error')) return all.length
        if (Date.now() > deadline) throw new Error(`After 120 s the statuses read: ${JSON.stringify(all)}`)
        await sleep(500)
      }
    })
    ctx.info('rows', `${String(marked)} with status error`)
    await ctx.step('every row still shows its files', async () => {
      const text = await ctx.page.getByTestId('sources-table').innerText()
      const rows = text.split('\n').filter((l) => /unreadable/.test(l) || /\d+(,\d{3})*\s/.test(l))
      ctx.info('table', `${String(rows.length)} lines with counts or status`)
      if (!/\d,\d{3}/.test(text)) throw new Error('No file count of a thousand or more is on the screen')
    })
    await ctx.screenshot('wsl-down-sources')
  },
})
