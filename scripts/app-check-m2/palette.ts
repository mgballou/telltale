/// <reference lib="dom" />
// `palette`: Ctrl+K opens the search palette, its matches ring the galaxy and the day strip, the
// arrows walk every section, Enter opens a run's Record page, and a picked filter narrows the Index.
//
//   node scripts/app-check.mjs scan --cold --timeout 300               once, to leave your profile
//   node scripts/app-check.mjs palette --timeout 300                   your logs, from that profile
//   node scripts/app-check.mjs palette --spec-dataset --timeout 300    the 1,070-run spec dataset, a first scan
//   node scripts/app-check.mjs palette --corpus --timeout 300          the 10,000-run corpus, a first scan
//
// It types a generic query (a tool name) one key at a time and prints the calls sent and aborted,
// the time from the last key to the frame that drew the rings, the rings drawn against the reply's
// `matchedRunIds`, and the strip's ringed days against its `matchedByDay`. It counts model-colored
// pixels on the field from a screenshot: none may be left while the palette shows matches. All
// from the page's own marks and `data-state`; the app has no test hook.
//
// It prints counts and times only. With your logs it never prints a title, a path or a name; the
// spec dataset's screenshots add two more queries, whose names are fictional.

import type { CheckContext } from '../app-check/check-api.ts'
import { defineCheck } from '../app-check/check-api.ts'
import type { Mark } from '../app-check-m1/scan.ts'
import { marksFrom, num, seedWarmProfile, sleep } from '../app-check-m1/scan.ts'
import { prepareCorpusProfile } from './corpus-check.ts'
import { pickRange, settled, until } from './index.ts'

/** A tool name every runner logs; generic, so it says nothing about your work. */
const QUERY = 'bash'
/** Over the 80 ms wait, so each key sends a call and the next key can abort it. */
const KEY_GAP_MS = 100
/** The fade is 180 ms; this leaves it done. */
const FADE_WAIT_MS = 400
/** The model swatches, as RGB: no pixel near one may stay on the field under a search. */
const SWATCHES: readonly (readonly [number, number, number])[] = [
  [0xa7, 0x8b, 0xfa],
  [0x38, 0xbd, 0xf8],
  [0x34, 0xd3, 0x99],
  [0xfb, 0xbf, 0x24],
  [0xfb, 0x71, 0x85],
]

const isCorpus = (args: readonly string[]): boolean => args.includes('--corpus') || args.includes('--spec-dataset')

function prepare(profile: string, args: readonly string[]): void {
  if (isCorpus(args)) prepareCorpusProfile(profile, args)
  else seedWarmProfile(profile, ['--warm'])
}

interface FieldState {
  readonly dots: number
  readonly expected: number
  readonly visibleExpected: number
  readonly labels: number
  readonly searchActive: boolean
  readonly searchMatched: number
  readonly searchRings: number
}

interface StripState {
  readonly searchActive: boolean
  readonly searchDays: number
  readonly searchRuns: number
}

interface Page {
  readonly hash: string
  readonly screen: string
  readonly open: boolean
  readonly loading: boolean
  readonly focused: string
  readonly options: readonly { readonly kind: string; readonly selected: boolean }[]
  readonly sections: readonly string[]
  readonly empty: boolean
  readonly chips: number
  readonly field: FieldState | null
  readonly strip: StripState | null
}

function readPage(): Page {
  const json = <T>(id: string): T | null => {
    const raw = document.querySelector<HTMLElement>(`[data-testid="${id}"]`)?.dataset['state']
    return raw === undefined ? null : (JSON.parse(raw) as T)
  }
  const palette = document.querySelector<HTMLElement>('[data-testid="search-palette"]')
  return {
    hash: window.location.hash,
    screen: document.querySelector<HTMLElement>('[data-testid="app-shell"]')?.dataset['screen'] ?? '',
    open: palette !== null,
    loading: palette?.dataset['loading'] === 'true',
    focused: document.activeElement?.getAttribute('data-testid') ?? '',
    options: [...document.querySelectorAll<HTMLElement>('[data-testid="search-palette-item"]')].map((o) => ({ kind: o.dataset['kind'] ?? '', selected: o.getAttribute('aria-selected') === 'true' })),
    sections: [...document.querySelectorAll<HTMLElement>('[data-testid="search-palette-list"] [data-section]')].map((s) => s.dataset['section'] ?? ''),
    empty: document.querySelector('[data-testid="search-palette-empty"]') !== null,
    chips: document.querySelectorAll('[data-testid="filter-chip"]').length,
    field: json<FieldState>('galaxy-field'),
    strip: json<StripState>('time-strip'),
  }
}

const pageNow = (ctx: CheckContext): Promise<Page> => ctx.page.evaluate(readPage)
const count = async (ctx: CheckContext, name: string): Promise<number> => (await marksFrom(ctx, name, 0)).length

/** Pixels on the field near a model swatch, from a screenshot clipped to the canvas, the palette's box left out. */
async function coloredPixels(ctx: CheckContext): Promise<number> {
  const box = await ctx.page.evaluate(() => {
    const r = document.querySelector('[data-testid="galaxy-canvas"]')?.getBoundingClientRect()
    const p = document.querySelector('[data-testid="search-palette"]')?.closest('[data-slot="modal"]')?.getBoundingClientRect() ?? null
    if (r === undefined) throw new Error('No galaxy canvas')
    return { left: r.left, top: r.top, width: r.width, height: r.height, skip: p === null ? null : { left: p.left - r.left, top: p.top - r.top, right: p.right - r.left, bottom: p.bottom - r.top } }
  })
  const png = await ctx.page.screenshot({ type: 'png', clip: { x: box.left, y: box.top, width: box.width, height: box.height } })
  return ctx.page.evaluate(
    async ([b64, cssWidth, skip, swatches]) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
      const off = new OffscreenCanvas(bitmap.width, bitmap.height)
      const g = off.getContext('2d')
      if (g === null) throw new Error('No offscreen 2D context')
      g.drawImage(bitmap, 0, 0)
      const data = g.getImageData(0, 0, bitmap.width, bitmap.height).data
      const k = bitmap.width / cssWidth
      let n = 0
      for (let y = 0; y < bitmap.height; y += 1) {
        for (let x = 0; x < bitmap.width; x += 1) {
          if (skip !== null && x >= skip.left * k && x <= skip.right * k && y >= skip.top * k && y <= skip.bottom * k) continue
          const i = (y * bitmap.width + x) * 4
          const r = data[i] ?? 0
          const gr = data[i + 1] ?? 0
          const b = data[i + 2] ?? 0
          if (swatches.some(([sr, sg, sb]) => Math.abs(r - sr) + Math.abs(gr - sg) + Math.abs(b - sb) < 60)) n += 1
        }
      }
      return n
    },
    [png.toString('base64'), box.width, box.skip, SWATCHES] as const,
  )
}

/** The newest `runs:palette-reply` that answered, after `from` replies. */
async function lastReply(ctx: CheckContext, from: number): Promise<Mark> {
  return until(ctx, 'search reply', 30, async () => {
    const page = await pageNow(ctx)
    if (page.loading) return undefined
    const replies = await marksFrom(ctx, 'runs:palette-reply', from)
    return replies.filter((m) => m.detail['ok'] === true).at(-1)
  })
}

async function openPalette(ctx: CheckContext): Promise<void> {
  await ctx.page.keyboard.press('Control+k')
  await ctx.page.getByTestId('search-palette-input').waitFor({ timeout: 10_000 })
}

/** Opens the palette, types `query` at once, and waits for its reply. */
async function search(ctx: CheckContext, query: string): Promise<Mark> {
  const from = await count(ctx, 'runs:palette-reply')
  await openPalette(ctx)
  await ctx.page.keyboard.type(query)
  return lastReply(ctx, from)
}

async function run(ctx: CheckContext): Promise<void> {
  const spec = ctx.args.includes('--spec-dataset')
  ctx.info('data', spec ? 'the 1,070-run spec dataset, a first scan' : isCorpus(ctx.args) ? 'the 10,000-run corpus, a first scan' : 'your logs, from the profile the last scan --cold left')

  let before: Page | null = null
  let colorsBefore = 0
  await ctx.step('the Index settles on All with every dot drawn', async () => {
    await ctx.page.waitForLoadState('load')
    await ctx.page.locator('[data-testid="app-shell"][data-screen="index"]').waitFor({ timeout: ctx.timeoutSeconds * 1000 })
    await settled(ctx, ctx.timeoutSeconds)
    await pickRange(ctx, 'All')
    await sleep(300)
    await settled(ctx, 60)
    before = await pageNow(ctx)
    if (before.field === null || before.field.expected === 0) throw new Error('The field drew no runs')
    colorsBefore = await coloredPixels(ctx)
    ctx.info('field', `${String(before.field.expected)} runs, ${String(before.field.labels)} tabs, ${String(colorsBefore)} model-colored pixels`)
  })

  await ctx.step('Ctrl+K opens the palette on the newest runs, and asks the reader nothing', async () => {
    const calls = await count(ctx, 'runs:palette-call')
    await openPalette(ctx)
    await sleep(300)
    const p = await pageNow(ctx)
    if (p.focused !== 'search-palette-input') throw new Error(`Focus is on ${p.focused || 'nothing'}, not the field`)
    if (p.sections.join() !== 'recent') throw new Error(`The empty palette lists ${p.sections.join() || 'nothing'}`)
    if ((await count(ctx, 'runs:palette-call')) !== calls) throw new Error('An empty query called search')
    ctx.info('empty query', `${String(p.options.length)} recent runs listed, 0 calls`)
  })

  let reply: Mark | null = null
  await ctx.step(`typing a ${String(QUERY.length)}-letter tool name one key at a time rings the matches`, async () => {
    const calls = await count(ctx, 'runs:palette-call')
    const replies = await count(ctx, 'runs:palette-reply')
    for (const key of QUERY) {
      await ctx.page.keyboard.press(key)
      await sleep(KEY_GAP_MS)
    }
    const last = await lastReply(ctx, replies)
    reply = last
    const seq = num(last.detail['seq'])
    const frame = await until(ctx, 'ring frame', 10, async () => (await marksFrom(ctx, 'runs:search-frame', 0)).find((m) => num(m.detail['seq']) === seq))
    const stripFrame = await until(ctx, 'strip ring frame', 10, async () => (await marksFrom(ctx, 'runs:strip-search-frame', 0)).find((m) => num(m.detail['seq']) === seq))
    const inputs = await marksFrom(ctx, 'runs:palette-input', 0)
    const lastKey = inputs.at(-1)
    if (lastKey === undefined) throw new Error('No key reached the field')
    const sent = (await marksFrom(ctx, 'runs:palette-call', calls)).length
    const answered = await marksFrom(ctx, 'runs:palette-reply', replies)
    const aborted = answered.filter((m) => m.detail['error'] === 'cancelled').length
    const failed = answered.filter((m) => m.detail['ok'] !== true && m.detail['error'] !== 'cancelled')
    if (failed.length > 0) throw new Error(`A search failed: ${String(failed[0]?.detail['error'])}`)
    if (sent > QUERY.length) throw new Error(`${String(sent)} calls for ${String(QUERY.length)} keys`)
    await sleep(FADE_WAIT_MS)
    const p = await pageNow(ctx)
    const matched = num(last.detail['matched'])
    const days = num(last.detail['days'])
    if (p.field === null || p.strip === null) throw new Error('No field or strip state')
    const wrong = [
      p.field.searchActive ? '' : 'the field is not in search mode',
      p.field.searchMatched === matched ? '' : `the field holds ${String(p.field.searchMatched)} matches, the reply ${String(matched)}`,
      p.field.searchRings === matched ? '' : `${String(p.field.searchRings)} rings drawn for ${String(matched)} matches`,
      p.strip.searchDays === days ? '' : `${String(p.strip.searchDays)} strip days ringed for ${String(days)} in matchedByDay`,
      p.strip.searchRuns === matched ? '' : `the ringed days hold ${String(p.strip.searchRuns)} matches, not ${String(matched)}`,
      p.field.labels === before?.field?.labels ? '' : `${String(p.field.labels)} tabs, ${String(before?.field?.labels)} before`,
    ].filter((x) => x !== '')
    if (wrong.length > 0) throw new Error(wrong.join('; '))
    const colored = await coloredPixels(ctx)
    if (matched > 0 && colored > 0) throw new Error(`${String(colored)} model-colored pixels left on the field under a search`)
    ctx.info('calls', `${String(QUERY.length)} keys ${String(KEY_GAP_MS)} ms apart: ${String(sent)} sent, ${String(aborted)} aborted, ${String(answered.length - aborted)} answered`)
    ctx.timing('last key to rings drawn', Math.round(frame.at - lastKey.at))
    ctx.timing('last key to strip rings drawn', Math.round(stripFrame.at - lastKey.at))
    ctx.timing('reader search', Math.round(num(last.detail['readerMs'])))
    ctx.info('rings', `${String(p.field.searchRings)} drawn, matchedRunIds ${String(matched)}; strip ${String(p.strip.searchDays)} days ringed, matchedByDay ${String(days)}`)
    ctx.info('colors', `${String(colored)} model-colored pixels under the search (${String(colorsBefore)} before); tabs ${String(p.field.labels)}, as before`)
    ctx.info('lists', `runs ${String(num(last.detail['runs']))}, files ${String(num(last.detail['files']))}, tools ${String(num(last.detail['tools']))}, suggestions ${String(num(last.detail['suggestions']))}`)
    await ctx.screenshot('palette-matches')
  })

  await ctx.step('Up and Down walk every item of every section', async () => {
    const p = await pageNow(ctx)
    const n = p.options.length
    if (n === 0) throw new Error('The query listed nothing')
    const visited: number[] = []
    for (let i = 0; i < n; i += 1) {
      const now = await pageNow(ctx)
      visited.push(now.options.findIndex((o) => o.selected))
      if (i < n - 1) await ctx.page.keyboard.press('ArrowDown')
    }
    await ctx.page.keyboard.press('ArrowDown')
    const stuck = (await pageNow(ctx)).options.findIndex((o) => o.selected)
    for (let i = 0; i < n; i += 1) await ctx.page.keyboard.press('ArrowUp')
    const top = (await pageNow(ctx)).options.findIndex((o) => o.selected)
    const expected = Array.from({ length: n }, (_, i) => i)
    if (visited.join() !== expected.join()) throw new Error(`Down visited ${visited.join(',')}`)
    if (stuck !== n - 1 || top !== 0) throw new Error(`Down past the end held ${String(stuck)}, Up back to the top reached ${String(top)}`)
    const kinds = [...new Set(p.options.map((o) => o.kind))]
    ctx.info('walk', `${String(n)} items over ${p.sections.join(', ')} (${kinds.join(', ')}); Down stops on the last, Up returns to the first`)
  })

  await ctx.step('Esc closes the palette and the colors come back', async () => {
    await ctx.page.keyboard.press('Escape')
    await sleep(FADE_WAIT_MS)
    const p = await pageNow(ctx)
    if (p.open) throw new Error('The palette is still open')
    if (p.field?.searchActive !== false || p.strip?.searchActive !== false) throw new Error('The field or strip still shows matches')
    if (p.field.dots !== before?.field?.dots) throw new Error(`${String(p.field.dots)} dots after, ${String(before?.field?.dots)} before`)
    const colored = await coloredPixels(ctx)
    if (colored === 0 && colorsBefore > 0) throw new Error('The field is still gray')
    ctx.info('closed', `${String(colored)} model-colored pixels (${String(colorsBefore)} before)`)
  })

  await ctx.step('Enter on a run opens its Record page', async () => {
    const r = await search(ctx, QUERY)
    if (num(r.detail['runs']) === 0) throw new Error('No run to open')
    const first = await ctx.page.evaluate(() => {
      const opt = document.querySelector('[data-testid="search-palette-item"][data-kind="run"][aria-selected="true"]')
      return opt?.querySelector('span.min-w-0')?.firstChild?.textContent ?? null
    })
    await ctx.page.keyboard.press('Enter')
    await ctx.page.waitForFunction(() => window.location.hash.startsWith('#/run/'), undefined, { timeout: 10_000 })
    await ctx.page.locator('[data-testid="screen-record"][data-state="view"], [data-testid="screen-record"][data-state="missing"]').waitFor({ timeout: 30_000 })
    const shown = await ctx.page.evaluate(() => ({
      title: document.querySelector('[data-testid="record-title"]')?.textContent ?? '',
      state: document.querySelector<HTMLElement>('[data-testid="screen-record"]')?.dataset['state'] ?? '',
      open: document.querySelector('[data-testid="search-palette"]') !== null,
    }))
    if (shown.open) throw new Error('The palette stayed open')
    if (first !== null && first.trim() !== '' && shown.title !== first) throw new Error('The Record page shows another title than the run picked')
    ctx.info('record', `#/run/<id> opened (${shown.state}); its title matches the row picked`)
    await ctx.screenshot('palette-record')
    await ctx.page.evaluate(() => {
      window.location.hash = '#/'
    })
    await ctx.page.locator('[data-testid="app-shell"][data-screen="index"]').waitFor({ timeout: 10_000 })
    await settled(ctx, 60)
  })

  await ctx.step('a picked filter becomes a chip that narrows the Index, and Reset clears it', async () => {
    await search(ctx, QUERY)
    const p = await pageNow(ctx)
    const at = ['filter', 'tool', 'file'].map((k) => p.options.findIndex((o) => o.kind === k)).find((i) => i >= 0)
    if (at === undefined) throw new Error('The query listed no file, tool or filter')
    const kind = p.options[at]?.kind ?? ''
    for (let i = 0; i < at; i += 1) await ctx.page.keyboard.press('ArrowDown')
    const frames = await count(ctx, 'runs:index-frame')
    await ctx.page.keyboard.press('Enter')
    await until(ctx, 'a chip and a new view', 30, async () => {
      const now = await pageNow(ctx)
      return !now.open && now.chips === 1 && (await count(ctx, 'runs:index-frame')) > frames ? now : undefined
    })
    const narrowed = await settled(ctx, 60)
    const after = await pageNow(ctx)
    const total = before?.field?.expected ?? 0
    const shown = after.field?.visibleExpected ?? -1
    if (shown > total || shown < 0) throw new Error(`${String(shown)} runs shown of ${String(total)}`)
    if (narrowed.screen !== 'index') throw new Error(`The pick left the app on ${narrowed.screen}`)
    ctx.info('chip', `a ${kind} pick: 1 chip, ${String(shown)} of ${String(total)} runs shown`)
    await ctx.screenshot('palette-chip')
    await ctx.page.getByTestId('filter-reset').getByRole('button').click()
    await until(ctx, 'the chip cleared', 30, async () => {
      const now = await pageNow(ctx)
      return now.chips === 0 && now.field?.visibleExpected === total ? now : undefined
    })
    ctx.info('reset', `0 chips, ${String(total)} of ${String(total)} runs shown`)
  })

  if (spec) {
    for (const [name, query] of [
      ['palette-invoice', 'invoice'],
      ['palette-webhook-retry', 'webhook retry'],
    ] as const) {
      await ctx.step(`screenshot: "${query}" on the spec dataset`, async () => {
        const r = await search(ctx, query)
        await sleep(FADE_WAIT_MS)
        const p = await pageNow(ctx)
        await ctx.screenshot(name)
        ctx.info(query, `${String(num(r.detail['matched']))} runs match, ${String(p.field?.searchRings ?? 0)} rings, sections ${p.sections.join(', ') || (p.empty ? 'none (the empty message)' : 'none')}`)
        await ctx.page.keyboard.press('Escape')
        await sleep(FADE_WAIT_MS)
      })
    }
  }

  if (reply === null) throw new Error('No reply was read')
}

export default defineCheck({
  description: 'The search palette: Ctrl+K, a query typed key by key with its calls sent and aborted, rings against matchedRunIds and matchedByDay, the arrow walk, Esc, Enter to Record, a filter chip. --spec-dataset or --corpus for a corpus.',
  flags: ['--corpus', '--spec-dataset'],
  prepare,
  run,
})
