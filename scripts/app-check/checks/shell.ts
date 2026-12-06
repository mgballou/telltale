/// <reference lib="dom" />
// `shell`: every screen sits in one shell under the top bar.
//
// 1. The app opens on the Index (on Sources before). The top bar is 44 px at the top of the window, and the
//    screen starts right under it.
// 2. Each of the five routes: the breadcrumb, range tabs live on Index and
//    Project and dimmed elsewhere, `Sources (n)`; one window screenshot per route.
// 3. A fixture source: the check writes fictional Codex runs (the package's fixture, copied) into
//    the scratch profile and adds the folder through `add_source_folder`. The reader scans it; the
//    `Sources (n)` dot must appear with `scan-started` and clear with `scan-finished`.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { defineCheck } from '../check-api.ts'
import type { CheckContext } from '../check-api.ts'

const CODEX_ROOT_ID = '00000000-0000-4000-8000-0000000000d1'
const FIXTURE = new URL(
  `../../../packages/agent-logs/fixtures/runs/codex/2026/11/20/rollout-2026-11-20T10-00-00-${CODEX_ROOT_ID}.jsonl`,
  import.meta.url,
)
/** Enough one-file runs that the scan lasts long enough to photograph the dot. */
const FIXTURE_RUNS = 600

interface RouteCase {
  readonly name: string
  readonly hash: string
  readonly screen: string
  readonly breadcrumb: readonly string[]
  readonly rangeActive: boolean
}

const ROUTES: readonly RouteCase[] = [
  { name: 'index', hash: '#/', screen: 'index', breadcrumb: ['All projects'], rangeActive: true },
  { name: 'project', hash: '#/project/example-app', screen: 'project', breadcrumb: ['All projects', 'Project'], rangeActive: true },
  { name: 'record', hash: '#/run/run-1', screen: 'record', breadcrumb: ['All projects', 'Project', 'Run'], rangeActive: false },
  { name: 'compare', hash: '#/compare', screen: 'compare', breadcrumb: ['All projects', 'Compare periods'], rangeActive: false },
  { name: 'sources', hash: '#/sources', screen: 'sources', breadcrumb: ['All projects', 'Sources'], rangeActive: false },
]

interface BarState {
  readonly screen: string
  readonly hash: string
  readonly crumbs: readonly string[]
  readonly crumbText: string
  readonly rangeActive: string
  readonly tabs: readonly { readonly label: string; readonly disabled: boolean; readonly selected: boolean; readonly color: string }[]
  readonly sources: string
  readonly dot: string
  readonly sourcesActive: string
  readonly esc: boolean
  readonly searchTitle: string
}

function readBar(): BarState {
  const bar = document.querySelector<HTMLElement>('[data-testid="app-topbar"]')
  if (bar === null) throw new Error('no top bar')
  const shell = document.querySelector<HTMLElement>('[data-testid="app-shell"]')
  const nav = bar.querySelector('nav[aria-label="Breadcrumb"]')
  const crumbs = [...(nav?.querySelectorAll('li:not([aria-hidden])') ?? [])].map((li) => li.textContent.trim())
  const holder = bar.querySelector<HTMLElement>('[data-testid="topbar-sources"]')
  return {
    screen: shell?.dataset['screen'] ?? '',
    hash: window.location.hash,
    crumbs,
    crumbText: nav?.textContent ?? '',
    rangeActive: bar.querySelector<HTMLElement>('[data-testid="topbar-range"]')?.dataset['active'] ?? '',
    tabs: [...bar.querySelectorAll<HTMLElement>('[role="tab"]')].map((t) => ({
      label: t.textContent.trim(),
      disabled: t.hasAttribute('disabled'),
      selected: t.getAttribute('aria-selected') === 'true',
      color: getComputedStyle(t).color,
    })),
    sources: holder?.querySelector('button')?.textContent.trim() ?? '',
    dot: holder?.dataset['dot'] ?? '',
    sourcesActive: holder?.querySelector('button')?.dataset['active'] ?? '',
    esc: bar.querySelector('[data-testid="topbar-esc"]') !== null,
    searchTitle: bar.querySelector('[data-testid="topbar-search"]')?.getAttribute('title') ?? '',
  }
}

function expectEqual(what: string, got: unknown, want: unknown): void {
  const g = JSON.stringify(got)
  const w = JSON.stringify(want)
  if (g !== w) throw new Error(`${what}: got ${g}, expected ${w}`)
}

/** Writes the fixture source under the scratch profile and returns its Windows path. */
function writeFixtureSource(ctx: CheckContext): string {
  const original = readFileSync(fileURLToPath(FIXTURE), 'utf8')
  const root = join(ctx.profile, 'fixture-codex')
  const day = join(root, '2026', '11', '20')
  mkdirSync(day, { recursive: true })
  writeFileSync(join(day, `rollout-2026-11-20T10-00-00-${CODEX_ROOT_ID}.jsonl`), original)
  for (let i = 1; i < FIXTURE_RUNS; i += 1) {
    const id = `00000000-0000-4000-8000-${(0x1000 + i).toString(16).padStart(12, '0')}`
    writeFileSync(join(day, `rollout-2026-11-20T11-00-00-${id}.jsonl`), original.replaceAll(CODEX_ROOT_ID, id))
  }
  return root
}

export default defineCheck({
  description: 'Visit each route, check and screenshot the top bar, and watch the Sources dot follow a real scan of a fixture source.',
  // A saved, empty source list: a fresh profile would add your WSL defaults and start a launch scan
  // of all your logs, and the dot would still show that scan when the fixture's begins.
  prepare(profile) {
    mkdirSync(join(profile, 'config'), { recursive: true })
    writeFileSync(join(profile, 'config', 'sources.json'), `${JSON.stringify({ format: 1, sources: [] }, null, 2)}\n`)
  },
  async run(ctx) {
    const { page } = ctx
    const wait = ctx.timeoutSeconds * 1000
    const settle = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))

    await ctx.step('the app opens on the Index', async () => {
      await page.waitForLoadState('load', { timeout: wait })
      await page.getByTestId('app-name').waitFor({ state: 'visible', timeout: wait })
      await page.evaluate(() => document.fonts.ready.then(() => undefined))
      await settle()
      const bar = await page.evaluate(readBar)
      expectEqual('start screen', [bar.screen, bar.hash], ['index', '#/'])
      ctx.info('start', `${bar.hash} · ${bar.crumbs.join(' › ')} · ${bar.sources}`)
    })

    await ctx.step('the top bar is 44 px, first, and the screen starts under it', async () => {
      const geometry = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-testid="app-topbar"]')
        const main = document.querySelector<HTMLElement>('[data-testid="app-shell"] > main')
        if (bar === null || main === null) return null
        const r = bar.getBoundingClientRect()
        // Every point of the band above the screen belongs to the top bar.
        const strays: string[] = []
        for (let x = 2; x < window.innerWidth; x += 40) {
          for (const y of [0, 22, 43]) {
            const hit = document.elementFromPoint(x, y)
            if (hit !== null && !bar.contains(hit)) strays.push(`${String(x)},${String(y)}:${hit.tagName}`)
          }
        }
        const lead = bar.firstElementChild as HTMLElement | null
        return {
          top: r.top,
          height: r.height,
          width: r.width,
          viewport: window.innerWidth,
          mainTop: main.getBoundingClientRect().top,
          shellChildren: [...(bar.parentElement?.children ?? [])].map((c) => c.tagName),
          banners: document.querySelectorAll('[role="banner"], header').length,
          strays,
          inset: lead === null ? '' : getComputedStyle(lead).paddingLeft,
          border: `${getComputedStyle(bar).borderBottomWidth} ${getComputedStyle(bar).borderBottomColor}`,
          background: getComputedStyle(bar).backgroundColor,
        }
      })
      if (geometry === null) throw new Error('No top bar or screen in the shell')
      expectEqual('top bar top', geometry.top, 0)
      expectEqual('top bar height', geometry.height, 44)
      expectEqual('top bar width', geometry.width, geometry.viewport)
      expectEqual('screen top', geometry.mainTop, 44)
      expectEqual('shell children', geometry.shellChildren, ['HEADER', 'MAIN'])
      expectEqual('banners', geometry.banners, 1)
      if (geometry.strays.length > 0) throw new Error(`Something else sits in the top band: ${geometry.strays.slice(0, 5).join(', ')}`)
      ctx.info('top bar', `${String(geometry.height)} px tall, ${String(geometry.width)} px wide, border ${geometry.border}, fill ${geometry.background}`)
      ctx.info('window inset', `${geometry.inset} (Windows draws its own title bar outside the webview; macOS gets 72 px)`)
    })

    for (const route of ROUTES) {
      await ctx.step(`route ${route.name}`, async () => {
        await page.evaluate((hash) => {
          window.location.hash = hash
        }, route.hash)
        await page.locator(`[data-testid="app-shell"][data-screen="${route.screen}"]`).waitFor({ timeout: wait })
        await settle()
        const bar = await page.evaluate(readBar)
        expectEqual(`${route.name} breadcrumb`, bar.crumbs, route.breadcrumb)
        if (/^\s*[<>‹›]/.test(bar.crumbText)) throw new Error(`${route.name}: the breadcrumb starts with ${bar.crumbText.trim()[0] ?? ''}`)
        expectEqual(`${route.name} range tabs active`, bar.rangeActive, String(route.rangeActive))
        expectEqual(
          `${route.name} tab labels`,
          bar.tabs.map((t) => t.label),
          ['24h', '7d', '30d', 'All'],
        )
        expectEqual(
          `${route.name} tabs disabled`,
          bar.tabs.map((t) => t.disabled),
          bar.tabs.map(() => !route.rangeActive),
        )
        if (!/^Sources \(\d+\)$/.test(bar.sources)) throw new Error(`${route.name}: the Sources button reads ${JSON.stringify(bar.sources)}`)
        expectEqual(`${route.name} Sources active`, bar.sourcesActive, String(route.screen === 'sources'))
        expectEqual(`${route.name} Esc`, bar.esc, route.screen === 'project')
        const selected = bar.tabs.find((t) => t.selected)
        // Dimmed means the whole group, the selected range too; live means it reads at full strength.
        const FULL = 'rgb(212, 216, 224)' // --rx-fg
        if (selected === undefined) throw new Error(`${route.name}: no range is selected`)
        if (route.rangeActive !== (selected.color === FULL)) {
          throw new Error(`${route.name}: the selected range tab paints ${selected.color} with the tabs ${route.rangeActive ? 'live' : 'dimmed'}`)
        }
        const file = await ctx.screenshot(`shell-${route.name}`)
        ctx.info(
          route.name,
          `${route.hash} · ${bar.crumbs.join(' › ')} · tabs ${route.rangeActive ? 'live' : 'dimmed'} (${selected.label} ${selected.color}) · ${bar.sources} · ${file}`,
        )
      })
    }

    await ctx.step('Esc on Project returns to the Index', async () => {
      await page.evaluate(() => {
        window.location.hash = '#/project/example-app'
      })
      await page.locator('[data-testid="app-shell"][data-screen="project"]').waitFor({ timeout: wait })
      await page.locator('[data-testid="topbar-esc"] button').click()
      await page.locator('[data-testid="app-shell"][data-screen="index"]').waitFor({ timeout: wait })
      await page.evaluate(() => {
        window.location.hash = '#/project/example-app'
      })
      await page.locator('[data-testid="app-shell"][data-screen="project"]').waitFor({ timeout: wait })
      await page.locator('body').press('Escape')
      await page.locator('[data-testid="app-shell"][data-screen="index"]').waitFor({ timeout: wait })
      const title = (await page.evaluate(readBar)).searchTitle
      if (title === '') throw new Error('The search trigger has no tooltip saying it opens nothing yet')
      ctx.info('search trigger', title)
    })

    await ctx.step('the Sources dot follows a scan of a fixture source', async () => {
      // The scan readout is on the readouts route, not the Sources screen.
      await page.evaluate(() => {
        window.location.hash = '#/readouts'
      })
      await page.locator('[data-testid="app-shell"][data-screen="readouts"]').waitFor({ timeout: wait })
      const before = await page.evaluate(readBar)
      expectEqual('dot before the scan', before.dot, '')
      const tabsLeft = () => page.locator('[data-testid="app-topbar"] [role="tab"]').first().evaluate((el) => el.getBoundingClientRect().left)
      const leftBefore = await tabsLeft()

      // Record every change of the dot and every reader event, with page times.
      await page.evaluate(() => {
        const holder = document.querySelector<HTMLElement>('[data-testid="topbar-sources"]')
        if (holder === null) throw new Error('no Sources button')
        const log: { at: number; what: string }[] = []
        Object.assign(window, { __shellLog: log })
        new MutationObserver(() => {
          log.push({ at: performance.now(), what: `dot=${holder.dataset['dot'] ?? ''} ${holder.textContent.trim()}` })
        }).observe(holder, { attributes: true, attributeFilter: ['data-dot', 'data-count'] })
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            const detail: unknown = (entry as PerformanceMark).detail
            const kind = typeof detail === 'object' && detail !== null && 'kind' in detail ? String(detail.kind) : '?'
            if (kind !== 'scan-progress') log.push({ at: entry.startTime, what: `event ${kind}` })
          }
        }).observe({ type: 'mark' })
      })

      const root = writeFixtureSource(ctx)
      ctx.info('fixture source', `${String(FIXTURE_RUNS)} fictional Codex runs at ${root}`)
      const added = await page.evaluate(async (path) => {
        const ipc = (window as unknown as { __TAURI_INTERNALS__?: { invoke(cmd: string, args: unknown): Promise<unknown> } }).__TAURI_INTERNALS__
        if (ipc === undefined) return 'no Tauri IPC in this page'
        const t0 = performance.now()
        try {
          await ipc.invoke('add_source_folder', { path, runner: 'codex' })
          return performance.now() - t0
        } catch (thrown) {
          return typeof thrown === 'string' ? thrown : JSON.stringify(thrown)
        }
      }, root)
      if (typeof added === 'string') throw new Error(`add_source_folder refused the fixture: ${added}`)

      await page.locator('[data-testid="topbar-sources"][data-dot="scanning"]').waitFor({ timeout: wait })
      const during = await ctx.screenshot('shell-scan-dot')
      const duringBar = await page.evaluate(readBar)
      // The dot must not push the range tabs aside as it comes and goes.
      expectEqual('range tabs x while the dot shows', await tabsLeft(), leftBefore)
      ctx.info('during the scan', `${duringBar.sources}, dot=${duringBar.dot} · ${during}`)

      await page.locator('[data-testid="topbar-sources"][data-dot=""]').waitFor({ timeout: wait })
      await page.locator('[data-testid="scan-readout"][data-state="done"]').waitFor({ timeout: wait })
      await settle()
      const after = await page.evaluate(readBar)
      const done = await ctx.screenshot('shell-scan-done')
      expectEqual('Sources after the scan', after.sources, 'Sources (1)')
      ctx.info('after the scan', `${after.sources}, dot=${after.dot === '' ? 'none' : after.dot} · ${done}`)

      const readout = await page.getByTestId('scan-readout').evaluate((el: HTMLElement) => ({ ...el.dataset }))
      ctx.info('scan', `${readout['runs'] ?? '?'} runs indexed, ${readout['problems'] ?? '?'} problems, ${readout['elapsedMs'] ?? '?'} ms (scan-finished)`)

      const log = await page.evaluate(() => (window as unknown as { __shellLog: { at: number; what: string }[] }).__shellLog)
      const t0 = log[0]?.at ?? 0
      for (const entry of log) ctx.info('  +' + String(Math.round(entry.at - t0)).padStart(5) + ' ms', entry.what)
      const started = log.find((e) => e.what === 'event scan-started')
      const finished = log.find((e) => e.what === 'event scan-finished')
      const shown = log.find((e) => e.what.startsWith('dot=scanning'))
      const cleared = log.find((e) => shown !== undefined && e.at >= shown.at && e.what.startsWith('dot= '))
      if (started === undefined || finished === undefined) throw new Error('The page never heard scan-started and scan-finished')
      if (shown === undefined || cleared === undefined) throw new Error('The dot did not appear and then clear')
      if (shown.at < started.at || cleared.at < finished.at) throw new Error('The dot moved before the scan events that drive it')
      ctx.timing('scan-started to dot shown', Math.round(shown.at - started.at))
      ctx.timing('scan-finished to dot cleared', Math.round(cleared.at - finished.at))
      ctx.timing('dot shown for', Math.round(cleared.at - shown.at))
    })
  },
})
