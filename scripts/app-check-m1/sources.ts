// `sources`: the Sources screen in the built app. Use --spec-dataset to avoid local logs.
//
//   node scripts/app-check.mjs sources --spec-dataset --timeout 300
//
// 1. Sources opens (the app itself opens on the Index). The fixture mode starts from a fictional
//    profile; once its launch scan ends, the screen shows source rows and the storage panel.
// 2. "Rescan all": the button shows loading, each row's badge reads `scanning…` with live
//    progress, then its status again. A MutationObserver in the page logs every
//    badge text with the page's time, so a change faster than a poll still shows.
// 3. Storage can be enabled, shows stored bytes per source, previews a pattern, and asks before
//    deleting matching stored copies. The fictional corpus is the only input in fixture mode.
//
// Registered by `scripts/app-check/checks/sources.ts`. Runs under Windows Node next to the app.
// In fixture mode it prints only fictional counts, sizes, dates and timings. Stills stay in the
// output folder outside the repo.

import { defineCheck } from '../app-check/check-api.ts'
import type { CheckContext } from '../app-check/check-api.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { prepareCorpusProfile } from '../app-check-m2/corpus-check.ts'
import type { Manifest } from '../app-check-m2/corpus.ts'
import { MANIFEST } from '../app-check-m2/corpus.ts'

export interface RowSeen {
  readonly id: string
  readonly label: string
  readonly runner: string
  readonly path: string
  readonly files: string
  readonly filesAlign: string
  readonly size: string
  readonly sizeAlign: string
  readonly range: string
  readonly lastScan: string
  readonly status: string
  readonly state: string
  readonly tone: string
  readonly color: string
  readonly height: number
}

export interface ScreenSeen {
  readonly rows: readonly RowSeen[]
  readonly heading: string
  readonly footer: string
  readonly rescanBusy: boolean
  readonly text: string
  readonly headers: readonly { readonly text: string; readonly align: string }[]
  readonly warnColor: string
  readonly badColor: string
  readonly storageHeading: string
  readonly storageEstimate: string
  readonly keepCopyChecked: string | null
}

// The page code is a string: the checks compile without DOM types.
const READ_SCREEN = `(() => {
  const colorOf = (name) => {
    const probe = document.createElement('span')
    probe.style.color = 'var(' + name + ')'
    document.body.appendChild(probe)
    const color = getComputedStyle(probe).color
    probe.remove()
    return color
  }
  const table = document.querySelector('[data-testid="sources-table"]')
  const rows = table === null ? [] : [...table.querySelectorAll('tbody tr[data-row-id]')].map((tr) => {
    const td = [...tr.querySelectorAll('td')]
    const status = tr.querySelector('[data-testid="source-status"]')
    const badge = tr.querySelector('[data-slot="badge"]')
    const editor = tr.querySelector('[data-testid="source-label-editor"] input')
    return {
      id: tr.dataset.rowId ?? '',
      label: editor !== null ? editor.value : (tr.querySelector('[data-testid="source-label"] span')?.textContent ?? ''),
      runner: td[1]?.textContent ?? '',
      path: tr.querySelector('[data-testid="source-path"]')?.getAttribute('title') ?? '',
      files: td[3]?.textContent ?? '',
      filesAlign: td[3] === undefined ? '' : getComputedStyle(td[3]).textAlign,
      size: td[4]?.textContent ?? '',
      sizeAlign: td[4] === undefined ? '' : getComputedStyle(td[4]).textAlign,
      range: td[5]?.textContent ?? '',
      lastScan: td[6]?.textContent ?? '',
      status: status?.textContent ?? '',
      state: status?.dataset.status ?? '',
      tone: badge?.dataset.tone ?? '',
      color: badge === null ? '' : getComputedStyle(badge).color,
      height: Math.round(tr.getBoundingClientRect().height),
    }
  })
  const rescan = [...document.querySelectorAll('[data-testid="sources-actions"] button')].find((b) => b.textContent.includes('Rescan all'))
  const headers = table === null ? [] : [...table.querySelectorAll('thead th')].map((th) => ({ text: th.textContent ?? '', align: getComputedStyle(th).textAlign }))
  const keepCopy = document.querySelector('[data-testid="storage-panel"] [role="checkbox"]')
  return {
    rows,
    heading: document.querySelector('[data-testid="screen-sources"] h1')?.textContent ?? '',
    footer: document.querySelector('[data-testid="sources-footer"]')?.textContent ?? '',
    rescanBusy: rescan?.getAttribute('aria-busy') === 'true',
    text: document.querySelector('[data-testid="screen-sources"]')?.textContent ?? '',
    headers,
    warnColor: colorOf('--rx-warn'),
    badColor: colorOf('--rx-bad'),
    storageHeading: document.querySelector('#storage-panel-title')?.textContent ?? '',
    storageEstimate: document.querySelector('[data-testid="storage-estimate"]')?.textContent ?? '',
    keepCopyChecked: keepCopy?.getAttribute('aria-checked') ?? null,
  }
})()`

/** Logs each row's badge text whenever it changes, with the page's time, into `window.__statusLog`. */
const WATCH_STATUS = `(() => {
  if (window.__statusLog !== undefined) return
  const log = []
  window.__statusLog = log
  const last = new Map()
  const read = () => {
    for (const tr of document.querySelectorAll('[data-testid="sources-table"] tbody tr[data-row-id]')) {
      const text = tr.querySelector('[data-testid="source-status"]')?.textContent ?? ''
      const id = tr.dataset.rowId ?? ''
      if (last.get(id) !== text) {
        last.set(id, text)
        log.push({ at: performance.now(), id, text })
      }
    }
  }
  read()
  new MutationObserver(read).observe(document.body, { subtree: true, childList: true, characterData: true })
})()`

export interface StatusEntry {
  readonly at: number
  readonly id: string
  readonly text: string
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export async function readScreen(ctx: CheckContext): Promise<ScreenSeen> {
  const raw: unknown = await ctx.page.evaluate(READ_SCREEN)
  if (!isRecord(raw)) throw new Error('The page gave no screen reading')
  // The page built this object from the fields above.
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- see above
  return raw as unknown as ScreenSeen
}

export async function watchStatus(ctx: CheckContext): Promise<void> {
  await ctx.page.evaluate(WATCH_STATUS)
}

export async function statusLog(ctx: CheckContext, from = 0): Promise<StatusEntry[]> {
  const raw: unknown = await ctx.page.evaluate(`(window.__statusLog ?? []).slice(${String(from)})`)
  if (!Array.isArray(raw)) return []
  return raw.flatMap((e: unknown) =>
    isRecord(e) && typeof e['at'] === 'number' && typeof e['id'] === 'string' && typeof e['text'] === 'string' ? [{ at: e['at'], id: e['id'], text: e['text'] }] : [],
  )
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** Polls `find` until it returns something, failing after `seconds` with `what`. */
export async function until<T>(what: string, seconds: number, find: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + seconds * 1000
  for (;;) {
    const found = await find()
    if (found !== undefined) return found
    if (Date.now() > deadline) throw new Error(`Gave up after ${String(seconds)} s waiting for ${what}`)
    await sleep(250)
  }
}

/** Every row scanned at least once, none scanning, and "Rescan all" idle. */
export const settled = (s: ScreenSeen, rows: number): boolean =>
  s.rows.length === rows && !s.rescanBusy && s.rows.every((r) => r.state !== 'scanning' && r.lastScan !== 'never')

/** Your first full scan reads about 8 GB over the share: 680 s at a load near 9, over 900 s at more. */
export const LAUNCH_SCAN_SECONDS = 1800
/** Copying the fictional corpus took 175 s on one built app, and the stored total shows only when it ends. */
export const COPY_SECONDS = 600

export const RANGE = /^[A-Z][a-z]{2} \d{1,2}(, \d{4})? – [A-Z][a-z]{2} \d{1,2}$/
export const RELATIVE = /^(just now|\d+ min ago|\d+ h ago|yesterday|\d+ days ago|[A-Z][a-z]{2} \d{1,2}, \d{4})$/
export const SCANNING_WITH_PROGRESS = /^scanning… (\d+%|[\d,]+\/[\d,]+)$/

export async function openSources(ctx: CheckContext): Promise<void> {
  await ctx.page.getByTestId('app-name').waitFor()
  const hash: unknown = await ctx.page.evaluate('window.location.hash')
  if (hash !== '#/sources') await ctx.page.evaluate("window.location.hash = '#/sources'")
  await ctx.page.getByTestId('screen-sources').waitFor()
}

export async function waitForLaunchScan(ctx: CheckContext, rows: number): Promise<ScreenSeen> {
  const started = Date.now()
  let still = false
  const seen = await until('every source scanned and none scanning', LAUNCH_SCAN_SECONDS, async () => {
    const s = await readScreen(ctx)
    // The launch can find fewer defaults than your three when `wsl.exe` fails under load (the
    // probe); then no wait helps. The reader says how many it loaded.
    const loaded: unknown = await ctx.page.evaluate(
      `performance.getEntriesByName('runs:reader-note').map((e) => e.detail).filter((d) => d && d.kind === 'sources-loaded').map((d) => d.sources).at(-1) ?? null`,
    )
    if (typeof loaded === 'number' && loaded < rows) {
      throw new Error(`The fresh profile loaded ${String(loaded)} sources, not your ${String(rows)} defaults: the WSL defaults probe found fewer folders`)
    }
    if (!still && s.rows.length === rows && s.rows.some((r) => r.state === 'scanning')) {
      still = true
      ctx.info('launch scan still', await ctx.screenshot('sources-launch-scanning'))
    }
    return settled(s, rows) ? s : undefined
  })
  ctx.timing('screen open to launch scan settled (check side)', Date.now() - started)
  return seen
}

const RUNNERS = ['Antigravity', 'Claude Code', 'Codex']

export default defineCheck({
  description: 'The Sources screen with its storage panel, source error rows, live scan progress and footer. Use --spec-dataset to write and scan only the fictional corpus.',
  flags: ['--spec-dataset'],
  prepare(profile, args) {
    if (args.includes('--spec-dataset')) prepareCorpusProfile(profile, args)
  },
  async run(ctx) {
    const spec = ctx.args.includes('--spec-dataset')
    const machine = (process.env['COMPUTERNAME'] ?? '').trim()
    const roots = spec
      ? (JSON.parse(readFileSync(join(ctx.profile, 'corpus', MANIFEST), 'utf8')) as Manifest).roots.length
      : 3
    await ctx.step('Sources opens', async () => {
      await openSources(ctx)
      const s = await readScreen(ctx)
      if (s.heading !== 'Sources') throw new Error(`The heading reads ${JSON.stringify(s.heading)}`)
      await watchStatus(ctx)
    })

    const launch = await ctx.step('the launch scan settles', () => waitForLaunchScan(ctx, roots))

    await ctx.step('one row per source: right-aligned files, size and stored bytes, dates, relative last scan, a badge', async () => {
      const runners = launch.rows.map((r) => r.runner).sort()
      if (!spec && JSON.stringify(runners) !== JSON.stringify(RUNNERS)) throw new Error(`The rows' runners are ${runners.join(', ')}`)
      for (const r of launch.rows) {
        if (r.filesAlign !== 'right' || r.sizeAlign !== 'right') throw new Error(`${r.runner}: files ${r.filesAlign}, size ${r.sizeAlign}`)
        if (!/^[\d,]+$/.test(r.files) || !/^\d+(\.\d)? (B|KB|MB|GB|TB)$/.test(r.size)) throw new Error(`${r.runner}: files "${r.files}", size "${r.size}"`)
        if (!RANGE.test(r.range)) throw new Error(`${r.runner}: range "${r.range}" is not two dates`)
        if (!RELATIVE.test(r.lastScan)) throw new Error(`${r.runner}: last scan "${r.lastScan}" is not a relative time`)
        if (r.status === '' || r.tone === '') throw new Error(`${r.runner}: no status badge`)
        if (r.tone === 'warning' && r.color !== launch.warnColor) throw new Error(`${r.runner}: a warning badge in ${r.color}`)
        if (r.tone === 'error' && r.color !== launch.badColor) throw new Error(`${r.runner}: an error badge in ${r.color}`)
        const label = r.label === machine ? 'the machine name' : `"${r.label}"`
        ctx.info(r.runner, `${r.files} files, ${r.size}, ${r.range}, last scan ${r.lastScan}, status ${r.status} (${r.tone}), label ${label}, row ${String(r.height)}px`)
      }
      const right = launch.headers.filter((h) => h.align === 'right').map((h) => h.text)
      if (JSON.stringify(right) !== JSON.stringify(['files', 'size', 'stored'])) throw new Error(`Right-aligned headers: ${right.join(', ')}`)
      ctx.info('still', await ctx.screenshot('sources'))
    })

    await ctx.step('Rescan all: a loading button, scanning… with live progress on each row, then its status', async () => {
      const from = (await statusLog(ctx)).length
      const before = new Map(launch.rows.map((r) => [r.id, r.status]))
      const t0 = Date.now()
      await ctx.page.getByRole('button', { name: 'Rescan all' }).click()
      const busy = await until('the Rescan all button to show loading', 10, async () => ((await readScreen(ctx)).rescanBusy ? true : undefined))
      ctx.timing('click to loading button', Date.now() - t0)
      let shot = false
      const after = await until('the rescan to settle', LAUNCH_SCAN_SECONDS, async () => {
        const s = await readScreen(ctx)
        if (!shot && s.rows.some((r) => SCANNING_WITH_PROGRESS.test(r.status))) {
          shot = true
          ctx.info('during the rescan', await ctx.screenshot('sources-rescan'))
        }
        return settled(s, roots) ? s : undefined
      })
      ctx.timing('click to every row settled', Date.now() - t0)
      const log = await statusLog(ctx, from)
      for (const r of after.rows) {
        const texts = log.filter((e) => e.id === r.id).map((e) => e.text)
        const scanning = texts.filter((t) => t.startsWith('scanning…'))
        const live = scanning.filter((t) => SCANNING_WITH_PROGRESS.test(t))
        if (scanning.length === 0) throw new Error(`${r.runner}: the badge never read scanning… (${texts.join(' | ')})`)
        const first = log.find((e) => e.id === r.id && e.text.startsWith('scanning…'))
        const back = log.find((e) => e.id === r.id && first !== undefined && e.at > first.at && !e.text.startsWith('scanning…'))
        if (back === undefined) throw new Error(`${r.runner}: the badge did not return from scanning…`)
        if (back.text !== r.status) throw new Error(`${r.runner}: the badge settled on "${back.text}" then "${r.status}"`)
        const shown = Math.round(back.at - (first?.at ?? back.at))
        ctx.info(
          r.runner,
          `${String(scanning.length)} scanning texts (${String(live.length)} with progress: ${live.slice(0, 4).join(', ')}${live.length > 4 ? ', …' : ''}), ${String(shown)} ms, then "${r.status}" (was "${before.get(r.id) ?? '?'}")`,
        )
      }
      if (!busy) throw new Error('The button never showed loading')
      if (!log.some((e) => SCANNING_WITH_PROGRESS.test(e.text))) throw new Error('No row showed progress while it scanned')
    })

    await ctx.step('the footer and storage panel show their current policy and estimate', async () => {
      const s = await readScreen(ctx)
      if (s.footer !== 'Estimated dollars use list prices.') throw new Error(`The footer reads ${JSON.stringify(s.footer)}`)
      if (s.storageHeading !== 'Storage') throw new Error(`Storage heading reads ${JSON.stringify(s.storageHeading)}`)
      if (s.keepCopyChecked !== 'false') throw new Error(`Keep a copy is ${JSON.stringify(s.keepCopyChecked)}`)
      if (!s.storageEstimate.startsWith('would use about ')) throw new Error(`Storage estimate reads ${JSON.stringify(s.storageEstimate)}`)
      if (/plan[- ]window/i.test(s.text)) throw new Error('The screen mentions plan windows')
      ctx.info('footer and storage panel', `${s.footer}; ${s.storageEstimate}; copy=${s.keepCopyChecked}`)
    })

    if (spec) {
      await ctx.step('Keep a copy stores fixture files and reports source totals', async () => {
        await ctx.page.getByRole('checkbox', { name: 'Keep a copy in app storage' }).check()
        const t0 = Date.now()
        // The copy has ended when its progress line is gone and the panel reports a stored total.
        const stored = await until('the copy to end with a stored total', COPY_SECONDS, async () => {
          const found = await ctx.page.evaluate(() => {
            const estimate = document.querySelector('[data-testid="storage-estimate"]')?.textContent ?? ''
            const rows = [...document.querySelectorAll('[data-testid^="source-stored-copy-"]')].map((node) => node.textContent ?? '')
            return { estimate, hasRowBytes: rows.some((text) => text !== '0 B') }
          })
          const total = /([\d.]+ (?:B|KB|MB|GB)) stored/.exec(found.estimate)
          return found.hasRowBytes && total !== null && !found.estimate.includes('Copying') ? total[1] : undefined
        })
        ctx.timing('Keep a copy to stored total', Date.now() - t0)
        const enabled = await readScreen(ctx)
        if (enabled.keepCopyChecked !== 'true') throw new Error('Keep a copy did not stay checked')
        ctx.info('copy state', `enabled; the panel reports ${stored} stored and a fixture source shows stored bytes`)
        ctx.info('still', await ctx.screenshot('sources-copy-on'))
      })

      await ctx.step('a matching never-copy preview shows before confirmation', async () => {
        const pattern = ctx.page.getByRole('textbox', { name: 'Never copy pattern' })
        await pattern.fill('*.jsonl')
        const preview = await until('the matching copy preview', 30, async () => {
          const locator = ctx.page.getByTestId('storage-preview')
          const text = await locator.textContent()
          return text !== null && /would be deleted/.test(text) ? text : undefined
        })
        if (!/[1-9][\d,]* (file|files)/.test(preview)) throw new Error(`No fixture copies matched: ${preview}`)
        ctx.info('preview', 'a fictional pattern matched stored copies; confirmation is still required')
        ctx.info('still', await ctx.screenshot('sources-pattern-preview'))
        await ctx.page.getByRole('button', { name: 'Save never-copy list' }).click()
        const dialog = ctx.page.getByRole('dialog', { name: 'Delete matching stored copies?' })
        await dialog.waitFor()
        if (!(await dialog.textContent())?.includes('would be deleted')) throw new Error('The confirmation did not repeat the matched count and bytes')
        ctx.info('still', await ctx.screenshot('sources-pattern-confirm'))
        await dialog.getByRole('button', { name: 'Cancel' }).click()
        await dialog.waitFor({ state: 'hidden' })
        const after = (await ctx.page.getByTestId('storage-estimate').textContent()) ?? ''
        if (!after.includes(' stored')) throw new Error(`Cancel left no stored total: ${after}`)
        ctx.info('cancel', 'the dialog closed and the stored total is still reported; nothing was deleted')
      })
    }
  },
})
